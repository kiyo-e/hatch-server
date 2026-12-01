// AWS Lambda MicroVMs `/run` lifecycle hook wrapper (zero-dependency single static binary).
//
// AWS Lambda MicroVMs invokes `POST /aws/lambda-microvms/runtime/v1/run` with `runHookPayload`
// (e.g. `{"env":{"HATCH_ENV_ID":"pr-1",...}}`) before routing traffic to the application.
// This wrapper:
//  1. Merges `payload.env` onto the container's initial environment (ignoring reserved wrapper keys)
//  2. Atomically writes a mode-0600 POSIX shell env file (`HATCH_ENV_FILE`, read only from image env)
//     so interactive shells (`AWS_SHELL_INGRESS`) and `hatch-exec` inherit the exact runtime Config Vars
//  3. Starts (or restarts) the target command, waits until its TCP port accepts connections,
//     and replies `200 OK`
//  4. Exits the wrapper if the running application crashes unexpectedly, so the MicroVM terminates
//     and hatch can recover it on the next request
//
// Usage:
//
//	hatch-run-hook -- bin/rails server -b 0.0.0.0 -p 8080
//
// Image-level environment variables (ignored if passed in runHookPayload):
//
//	HATCH_HOOK_HOST          Hook listener host (default: 0.0.0.0; AWS invokes hooks over guest netns)
//	HATCH_HOOK_PORT          Hook listener port (default: 9000)
//	HATCH_APP_HOST           Application host to poll for readiness (default: 127.0.0.1)
//	HATCH_APP_PORT           Application port to poll (default: APP_TARGET_PORT || PORT || 8080)
//	HATCH_ENV_FILE           POSIX shell file for shell/console sessions (default: /tmp/hatch-runtime-env.sh, "none" to disable)
//	HATCH_READY_TIMEOUT_MS   Readiness timeout in milliseconds (default: 55000)
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	runtimePrefix = "/aws/lambda-microvms/runtime/v1"
	maxBodyBytes  = 65536
)

var (
	envKeyRegex = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,255}$`)
	noopHooks   = map[string]bool{
		"/ready":     true,
		"/resume":    true,
		"/suspend":   true,
		"/terminate": true,
		"/validate":  true,
	}
	// Wrapper control variables must only come from the image environment, never from runtime Config Vars.
	reservedEnvKeys = map[string]bool{
		"HATCH_HOOK_HOST":        true,
		"HATCH_HOOK_PORT":        true,
		"HATCH_APP_HOST":         true,
		"HATCH_APP_PORT":         true,
		"HATCH_ENV_FILE":         true,
		"HATCH_READY_TIMEOUT_MS": true,
		"HATCH_WORKDIR":          true,
	}
)

type config struct {
	command        string
	args           []string
	baseEnv        map[string]string
	hookHost       string
	hookPort       int
	appHost        string
	appPort        int
	envFile        string
	readyTimeoutMs int
}

type managedProcess struct {
	cmd  *exec.Cmd
	done chan struct{}

	mu               sync.Mutex
	exited           bool
	exitCode         int
	hasExitCode      bool
	termSig          syscall.Signal
	expectedStop     bool
	armed            bool
	onUnexpectedExit func(code int, hasCode bool, sig syscall.Signal)
}

func startManagedProcess(command string, args []string, env []string, onUnexpectedExit func(int, bool, syscall.Signal)) (*managedProcess, error) {
	cmd := exec.Command(command, args...)
	cmd.Env = env
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	if err := cmd.Start(); err != nil {
		return nil, err
	}

	mp := &managedProcess{
		cmd:              cmd,
		done:             make(chan struct{}),
		onUnexpectedExit: onUnexpectedExit,
	}

	go func() {
		err := cmd.Wait()
		var exitCode int
		var hasCode bool
		var termSig syscall.Signal

		if cmd.ProcessState != nil {
			if ws, ok := cmd.ProcessState.Sys().(syscall.WaitStatus); ok {
				if ws.Signaled() {
					termSig = ws.Signal()
				} else {
					exitCode = ws.ExitStatus()
					hasCode = true
				}
			} else {
				exitCode = cmd.ProcessState.ExitCode()
				hasCode = true
			}
		} else if err != nil {
			exitCode = 1
			hasCode = true
		}

		mp.mu.Lock()
		mp.exited = true
		mp.exitCode = exitCode
		mp.hasExitCode = hasCode
		mp.termSig = termSig
		fire := mp.armed && !mp.expectedStop && mp.onUnexpectedExit != nil
		cb := mp.onUnexpectedExit
		mp.mu.Unlock()

		close(mp.done)
		if fire {
			cb(exitCode, hasCode, termSig)
		}
	}()

	return mp, nil
}

func (mp *managedProcess) armUnexpectedExit() {
	mp.mu.Lock()
	mp.armed = true
	fire := mp.exited && !mp.expectedStop && mp.onUnexpectedExit != nil
	cb := mp.onUnexpectedExit
	code, hasCode, sig := mp.exitCode, mp.hasExitCode, mp.termSig
	mp.mu.Unlock()

	if fire {
		cb(code, hasCode, sig)
	}
}

func (mp *managedProcess) statusSummary() string {
	mp.mu.Lock()
	defer mp.mu.Unlock()
	codeStr := "null"
	if mp.hasExitCode {
		codeStr = strconv.Itoa(mp.exitCode)
	}
	sigStr := "null"
	if mp.termSig != 0 {
		sigStr = mp.termSig.String()
	}
	return fmt.Sprintf("code=%s, signal=%s", codeStr, sigStr)
}

func (mp *managedProcess) killGroup(sig syscall.Signal) {
	if mp.cmd == nil || mp.cmd.Process == nil {
		return
	}
	pid := mp.cmd.Process.Pid
	if err := syscall.Kill(-pid, sig); err != nil {
		_ = syscall.Kill(pid, sig)
	}
}

func (mp *managedProcess) stop(grace time.Duration) {
	if mp == nil {
		return
	}
	mp.mu.Lock()
	mp.expectedStop = true
	alreadyExited := mp.exited
	mp.mu.Unlock()
	if alreadyExited {
		return
	}

	mp.killGroup(syscall.SIGTERM)
	select {
	case <-mp.done:
		return
	case <-time.After(grace):
	}

	mp.killGroup(syscall.SIGKILL)
	select {
	case <-mp.done:
	case <-time.After(2 * time.Second):
	}
}

type supervisor struct {
	cfg          config
	startMu      sync.Mutex
	stateMu      sync.Mutex
	child        *managedProcess
	writtenKeys  map[string]bool
	shuttingDown atomic.Bool
}

func shellSingleQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", `'\''`) + "'"
}

func (s *supervisor) writeRuntimeEnvFile(overrides map[string]string) error {
	target := s.cfg.envFile
	if target == "" || target == "none" {
		return nil
	}

	lines := []string{"# Generated by hatch-run-hook; do not edit."}

	var removedKeys []string
	for prevKey := range s.writtenKeys {
		if _, ok := overrides[prevKey]; !ok {
			removedKeys = append(removedKeys, prevKey)
		}
	}
	sort.Strings(removedKeys)
	for _, prevKey := range removedKeys {
		if baseVal, ok := s.cfg.baseEnv[prevKey]; ok {
			lines = append(lines, fmt.Sprintf("export %s=%s", prevKey, shellSingleQuote(baseVal)))
		} else {
			lines = append(lines, fmt.Sprintf("unset %s", prevKey))
		}
	}

	var nextKeyList []string
	for k := range overrides {
		nextKeyList = append(nextKeyList, k)
	}
	sort.Strings(nextKeyList)

	nextKeys := make(map[string]bool, len(nextKeyList))
	for _, k := range nextKeyList {
		lines = append(lines, fmt.Sprintf("export %s=%s", k, shellSingleQuote(overrides[k])))
		nextKeys[k] = true
	}
	lines = append(lines, "")

	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return err
	}
	tmpFile := fmt.Sprintf("%s.tmp.%d", target, os.Getpid())
	f, err := os.OpenFile(tmpFile, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if err := f.Chmod(0o600); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpFile)
		return err
	}
	if _, err := f.WriteString(strings.Join(lines, "\n")); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpFile)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmpFile)
		return err
	}
	if err := os.Rename(tmpFile, target); err != nil {
		_ = os.Remove(tmpFile)
		return err
	}
	s.writtenKeys = nextKeys
	return nil
}

func (s *supervisor) waitForReady(mp *managedProcess) error {
	addr := net.JoinHostPort(s.cfg.appHost, strconv.Itoa(s.cfg.appPort))
	deadline := time.Now().Add(time.Duration(s.cfg.readyTimeoutMs) * time.Millisecond)

	for time.Now().Before(deadline) {
		select {
		case <-mp.done:
			return fmt.Errorf("child process exited before port %d became ready (%s)", s.cfg.appPort, mp.statusSummary())
		default:
		}

		conn, err := net.DialTimeout("tcp", addr, 250*time.Millisecond)
		if err == nil {
			_ = conn.Close()
			return nil
		}
		time.Sleep(50 * time.Millisecond)
	}
	return fmt.Errorf("timed out waiting for %s after %dms", addr, s.cfg.readyTimeoutMs)
}

func (s *supervisor) startWithEnv(overrides map[string]string) error {
	s.startMu.Lock()
	defer s.startMu.Unlock()

	s.stateMu.Lock()
	prev := s.child
	s.stateMu.Unlock()
	if prev != nil {
		prev.stop(5 * time.Second)
	}

	if err := s.writeRuntimeEnvFile(overrides); err != nil {
		return err
	}

	merged := make(map[string]string, len(s.cfg.baseEnv)+len(overrides))
	for k, v := range s.cfg.baseEnv {
		merged[k] = v
	}
	for k, v := range overrides {
		merged[k] = v
	}
	envList := make([]string, 0, len(merged))
	for k, v := range merged {
		envList = append(envList, k+"="+v)
	}

	mp, err := startManagedProcess(s.cfg.command, s.cfg.args, envList, func(code int, hasCode bool, sig syscall.Signal) {
		if s.shuttingDown.Load() {
			return
		}
		codeStr := "null"
		if hasCode {
			codeStr = strconv.Itoa(code)
		}
		sigStr := "null"
		if sig != 0 {
			sigStr = sig.String()
		}
		fmt.Fprintf(os.Stderr, "[hatch-run-hook] child process exited unexpectedly (code=%s, signal=%s); exiting wrapper\n", codeStr, sigStr)
		if hasCode && code != 0 {
			os.Exit(code)
		}
		os.Exit(1)
	})
	if err != nil {
		return err
	}

	s.stateMu.Lock()
	s.child = mp
	s.stateMu.Unlock()

	if err := s.waitForReady(mp); err != nil {
		mp.stop(5 * time.Second)
		s.stateMu.Lock()
		if s.child == mp {
			s.child = nil
		}
		s.stateMu.Unlock()
		return err
	}

	mp.armUnexpectedExit()
	return nil
}

func (s *supervisor) stopCurrent() {
	s.stateMu.Lock()
	cur := s.child
	s.stateMu.Unlock()
	if cur != nil {
		cur.stop(5 * time.Second)
	}
}

func extractEnvOverrides(rawBody []byte) (map[string]string, error) {
	trimmed := bytes.TrimSpace(rawBody)
	if len(trimmed) == 0 {
		return map[string]string{}, nil
	}

	var top any
	if err := json.Unmarshal(trimmed, &top); err != nil {
		return nil, err
	}
	body, ok := top.(map[string]any)
	if !ok {
		return map[string]string{}, nil
	}

	payload := body
	if rawPayload, exists := body["runHookPayload"]; exists {
		if rawPayload == nil {
			return map[string]string{}, nil
		}
		strPayload, ok := rawPayload.(string)
		if !ok {
			return nil, errors.New("runHookPayload must be a string")
		}
		strTrimmed := strings.TrimSpace(strPayload)
		if strTrimmed == "" {
			return map[string]string{}, nil
		}
		var inner any
		if err := json.Unmarshal([]byte(strTrimmed), &inner); err != nil {
			return nil, err
		}
		innerObj, ok := inner.(map[string]any)
		if !ok {
			return map[string]string{}, nil
		}
		payload = innerObj
	}

	envObj, ok := payload["env"].(map[string]any)
	if !ok {
		return map[string]string{}, nil
	}

	filtered := make(map[string]string)
	for key, rawVal := range envObj {
		val, ok := rawVal.(string)
		if !ok {
			continue
		}
		if !envKeyRegex.MatchString(key) || reservedEnvKeys[key] || strings.ContainsRune(val, '\x00') {
			continue
		}
		filtered[key] = val
	}
	return filtered, nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	data, _ := json.Marshal(payload)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(data)
}

func parseIntEnv(env map[string]string, fallback int, keys ...string) int {
	for _, k := range keys {
		v := strings.TrimSpace(env[k])
		if v == "" {
			continue
		}
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return fallback
}

func loadConfig(argv []string) (config, error) {
	if len(argv) > 0 && argv[0] == "--" {
		argv = argv[1:]
	}
	if len(argv) == 0 {
		return config{}, errors.New("usage: hatch-run-hook -- <command> [args...]")
	}

	baseEnv := make(map[string]string)
	for _, entry := range os.Environ() {
		if idx := strings.IndexByte(entry, '='); idx >= 0 {
			baseEnv[entry[:idx]] = entry[idx+1:]
		}
	}

	hookHost := strings.TrimSpace(baseEnv["HATCH_HOOK_HOST"])
	if hookHost == "" {
		hookHost = "0.0.0.0"
	}
	appHost := strings.TrimSpace(baseEnv["HATCH_APP_HOST"])
	if appHost == "" {
		appHost = "127.0.0.1"
	}
	envFile, hasEnvFile := baseEnv["HATCH_ENV_FILE"]
	if !hasEnvFile {
		envFile = "/tmp/hatch-runtime-env.sh"
	}
	envFile = strings.TrimSpace(envFile)

	return config{
		command:        argv[0],
		args:           argv[1:],
		baseEnv:        baseEnv,
		hookHost:       hookHost,
		hookPort:       parseIntEnv(baseEnv, 9000, "HATCH_HOOK_PORT"),
		appHost:        appHost,
		appPort:        parseIntEnv(baseEnv, 8080, "HATCH_APP_PORT", "APP_TARGET_PORT", "PORT"),
		envFile:        envFile,
		readyTimeoutMs: parseIntEnv(baseEnv, 55000, "HATCH_READY_TIMEOUT_MS"),
	}, nil
}

func main() {
	cfg, err := loadConfig(os.Args[1:])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}

	sup := &supervisor{
		cfg:         cfg,
		writtenKeys: make(map[string]bool),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		rawPath := r.URL.Path
		hookPath := rawPath
		if strings.HasPrefix(rawPath, runtimePrefix+"/") {
			hookPath = rawPath[len(runtimePrefix):]
		}

		if noopHooks[hookPath] {
			writeJSON(w, http.StatusOK, map[string]any{"ok": true})
			return
		}
		if hookPath != "/run" {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "Not Found"})
			return
		}
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "Method Not Allowed"})
			return
		}

		limited := io.LimitReader(r.Body, maxBodyBytes+1)
		rawBody, err := io.ReadAll(limited)
		if err != nil || len(rawBody) > maxBodyBytes {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "Invalid JSON body"})
			return
		}

		overrides, err := extractEnvOverrides(rawBody)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "Invalid JSON body"})
			return
		}

		if err := sup.startWithEnv(overrides); err != nil {
			fmt.Fprintf(os.Stderr, "[hatch-run-hook] failed to start app: %v\n", err)
			writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}

		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	})

	listenAddr := net.JoinHostPort(cfg.hookHost, strconv.Itoa(cfg.hookPort))
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[hatch-run-hook] failed to listen on %s: %v\n", listenAddr, err)
		os.Exit(1)
	}

	srv := &http.Server{Handler: mux}
	fmt.Printf("[hatch-run-hook] listening on http://%s/run\n", ln.Addr().String())

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-sigCh
		sup.shuttingDown.Store(true)
		_ = srv.Close()
		sup.stopCurrent()
		os.Exit(0)
	}()

	if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintf(os.Stderr, "[hatch-run-hook] server error: %v\n", err)
		os.Exit(1)
	}

	// Wait for shutdown goroutine to call os.Exit(0).
	select {}
}

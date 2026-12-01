#!/usr/bin/env ruby
# frozen_string_literal: true

# AWS Lambda MicroVMs `/run` lifecycle hook wrapper (Ruby stdlib only; compatible with `ruby --disable-gems`).
#
# Provides identical behavior to `hatch-run-hook.mjs` for container images without Node.js (such as
# standard Rails `ruby:*-slim` images):
#   1. Merges `runHookPayload` `env` overrides onto the container's initial environment (ignoring reserved wrapper keys)
#   2. Atomically writes a mode-0600 POSIX shell env file (`HATCH_ENV_FILE`, read only from image env)
#      for `AWS_SHELL_INGRESS` / `hatch-exec`
#   3. Runs an optional release command (`HATCH_RELEASE_COMMAND`, read only from image env) with Config Vars
#   4. Starts (or restarts) the target command, polls its TCP port until ready, and replies `200 OK`
#   5. Exits the wrapper if the running application crashes unexpectedly, so the MicroVM terminates
#      and hatch can recover it on the next request

$stdout.sync = true
$stderr.sync = true

require "json"
require "socket"

raw_args = ARGV.dup
cmd_args = raw_args.first == "--" ? raw_args.drop(1) : raw_args
if cmd_args.empty?
  warn "Usage: hatch-run-hook.rb -- <command> [args...]"
  exit 2
end

COMMAND = cmd_args.first
ARGS = cmd_args.drop(1)

BASE_ENV = ENV.to_h
if BASE_ENV.key?("HATCH_ORIG_RUBYOPT")
  orig_rubyopt = BASE_ENV.delete("HATCH_ORIG_RUBYOPT")
  if orig_rubyopt == "__UNSET__"
    BASE_ENV.delete("RUBYOPT")
  else
    BASE_ENV["RUBYOPT"] = orig_rubyopt
  end
end

def parse_int_or(val, default)
  return default if val.nil? || val.strip.empty?
  Integer(val, 10)
rescue ArgumentError
  default
end

HOOK_HOST = (BASE_ENV["HATCH_HOOK_HOST"] && !BASE_ENV["HATCH_HOOK_HOST"].empty?) ? BASE_ENV["HATCH_HOOK_HOST"] : "0.0.0.0"
HOOK_PORT = Integer(BASE_ENV["HATCH_HOOK_PORT"] || "9000", 10)
ENV_FILE = (BASE_ENV["HATCH_ENV_FILE"] || "/tmp/hatch-runtime-env.sh").strip
RELEASE_CMD = (BASE_ENV["HATCH_RELEASE_COMMAND"] || "").strip
RUN_BUDGET_MS = parse_int_or(BASE_ENV["HATCH_RUN_TIMEOUT_MS"], 55_000)
RELEASE_TIMEOUT_CONFIG_MS = parse_int_or(BASE_ENV["HATCH_RELEASE_TIMEOUT_MS"], 45_000)
READY_TIMEOUT_CONFIG_MS = parse_int_or(BASE_ENV["HATCH_READY_TIMEOUT_MS"], 30_000)
APP_HOST = (BASE_ENV["HATCH_APP_HOST"] && !BASE_ENV["HATCH_APP_HOST"].empty?) ? BASE_ENV["HATCH_APP_HOST"] : "127.0.0.1"
APP_PORT = Integer([BASE_ENV["HATCH_APP_PORT"], BASE_ENV["APP_TARGET_PORT"], BASE_ENV["PORT"]].find { |v| v && !v.empty? } || "8080", 10)

ENV_KEY_REGEX = /\A[A-Za-z_][A-Za-z0-9_]{0,255}\z/
# Wrapper control variables must only come from the image environment, never from runtime Config Vars.
RESERVED_ENV_KEYS = {
  "HATCH_HOOK_HOST" => true,
  "HATCH_HOOK_PORT" => true,
  "HATCH_APP_HOST" => true,
  "HATCH_APP_PORT" => true,
  "HATCH_ENV_FILE" => true,
  "HATCH_RELEASE_COMMAND" => true,
  "HATCH_RELEASE_TIMEOUT_MS" => true,
  "HATCH_READY_TIMEOUT_MS" => true,
  "HATCH_RUN_TIMEOUT_MS" => true,
  "HATCH_WORKDIR" => true,
  "HATCH_ORIG_RUBYOPT" => true
}.freeze
RUNTIME_PREFIX = "/aws/lambda-microvms/runtime/v1"
NOOP_HOOKS = { "/ready" => true, "/resume" => true, "/suspend" => true, "/terminate" => true, "/validate" => true }.freeze
MAX_BODY_BYTES = 65_536

class ManagedProcess
  attr_reader :pid

  def initialize(pid, on_unexpected_exit: nil)
    @pid = pid
    @mutex = Mutex.new
    @cond = ConditionVariable.new
    @reaped = false
    @exit_code = nil
    @term_sig = nil
    @expected_stop = false
    @armed = false
    @on_unexpected_exit = on_unexpected_exit
    @watcher = Thread.new do
      _, status = Process.waitpid2(pid)
      callback = nil
      code = nil
      sig = nil
      @mutex.synchronize do
        @reaped = true
        @exit_code = status.exitstatus
        @term_sig = status.termsig
        if @armed && !@expected_stop && @on_unexpected_exit
          callback = @on_unexpected_exit
          code = @exit_code
          sig = @term_sig
        end
        @cond.broadcast
      end
      callback&.call(code, sig)
    rescue Errno::ECHILD
      @mutex.synchronize do
        @reaped = true
        @cond.broadcast
      end
    end
  end

  def arm_unexpected_exit!
    callback = nil
    code = nil
    sig = nil
    @mutex.synchronize do
      @armed = true
      if @reaped && !@expected_stop && @on_unexpected_exit
        callback = @on_unexpected_exit
        code = @exit_code
        sig = @term_sig
      end
    end
    callback&.call(code, sig)
  end

  def exited?
    @mutex.synchronize { @reaped }
  end

  def status_summary
    @mutex.synchronize { [(@exit_code.nil? ? "null" : @exit_code), (@term_sig.nil? ? "null" : Signal.signame(@term_sig) || @term_sig)] }
  end

  def wait(timeout_sec = nil)
    @mutex.synchronize do
      @cond.wait(@mutex, timeout_sec) unless @reaped
      @reaped
    end
  end

  def stop(grace_sec = 5.0)
    @mutex.synchronize { @expected_stop = true }
    return if exited?
    kill_group("TERM")
    return if wait(grace_sec)
    kill_group("KILL")
    wait(2.0)
  end

  private

  def kill_group(sig)
    Process.kill(sig, -@pid)
  rescue Errno::ESRCH, Errno::EPERM
    begin
      Process.kill(sig, @pid)
    rescue Errno::ESRCH, Errno::EPERM
      nil
    end
  end
end

STATE_MUTEX = Mutex.new
START_MUTEX = Mutex.new
$child_proc = nil
$release_proc = nil
$written_override_keys = {}
$shutting_down = false

def mkdir_p(dir)
  return if dir.nil? || dir.empty? || dir == "." || dir == "/" || File.directory?(dir)
  mkdir_p(File.dirname(dir))
  Dir.mkdir(dir, 0o700)
rescue Errno::EEXIST
  nil
end

def shell_single_quote(val)
  "'#{val.gsub("'") { "'\\''" }}'"
end

def write_runtime_env_file(target_file, overrides)
  return if target_file.nil? || target_file.empty? || target_file == "none"

  lines = ["# Generated by hatch-run-hook; do not edit."]
  $written_override_keys.each_key do |prev_key|
    next if overrides.key?(prev_key)
    if BASE_ENV.key?(prev_key)
      lines << "export #{prev_key}=#{shell_single_quote(BASE_ENV[prev_key])}"
    else
      lines << "unset #{prev_key}"
    end
  end

  next_keys = {}
  overrides.each do |key, value|
    lines << "export #{key}=#{shell_single_quote(value)}"
    next_keys[key] = true
  end
  lines << ""

  mkdir_p(File.dirname(target_file))
  tmp_file = "#{target_file}.tmp.#{Process.pid}.#{Thread.current.object_id}"
  begin
    File.open(tmp_file, File::WRONLY | File::CREAT | File::TRUNC, 0o600) do |f|
      f.chmod(0o600)
      f.write(lines.join("\n"))
    end
    File.rename(tmp_file, target_file)
    $written_override_keys = next_keys
  rescue StandardError => e
    begin
      File.unlink(tmp_file) if File.exist?(tmp_file)
    rescue StandardError
      nil
    end
    raise e
  end
end

def run_release_command(cmd, env, timeout_ms)
  pid = Process.spawn(env, "/bin/sh", "-c", cmd, unsetenv_others: true, pgroup: true)
  managed = ManagedProcess.new(pid)
  STATE_MUTEX.synchronize { $release_proc = managed }
  begin
    finished = managed.wait(timeout_ms / 1000.0)
    unless finished
      managed.stop
      raise "Release command timed out after #{timeout_ms}ms"
    end
    code, sig = managed.status_summary
    raise "Release command failed (code=#{code}, signal=#{sig})" unless code == 0
  ensure
    STATE_MUTEX.synchronize { $release_proc = nil if $release_proc == managed }
  end
end

def can_connect?(host, port)
  sock = Socket.tcp(host, port, connect_timeout: 0.25)
  sock.close
  true
rescue StandardError
  false
end

def wait_for_ready(managed, host, port, timeout_ms)
  deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + (timeout_ms / 1000.0)
  while Process.clock_gettime(Process::CLOCK_MONOTONIC) < deadline
    if managed.exited?
      code, sig = managed.status_summary
      raise "Child process exited before port #{port} became ready (code=#{code}, signal=#{sig})"
    end
    return if can_connect?(host, port)
    sleep 0.05
  end
  raise "Timed out waiting for #{host}:#{port} after #{timeout_ms}ms"
end

def start_with_env(overrides)
  current = STATE_MUTEX.synchronize { $child_proc }
  current&.stop

  env = BASE_ENV.merge(overrides)
  write_runtime_env_file(ENV_FILE, overrides)

  run_deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + (RUN_BUDGET_MS / 1000.0)

  if !RELEASE_CMD.empty? && RELEASE_CMD != "none"
    remaining_ms = [1000, ((run_deadline - Process.clock_gettime(Process::CLOCK_MONOTONIC)) * 1000).to_i].max
    release_timeout_ms = [RELEASE_TIMEOUT_CONFIG_MS, remaining_ms].min
    run_release_command(RELEASE_CMD, env, release_timeout_ms)
  end

  remaining_ms = [1000, ((run_deadline - Process.clock_gettime(Process::CLOCK_MONOTONIC)) * 1000).to_i].max
  ready_timeout_ms = [READY_TIMEOUT_CONFIG_MS, remaining_ms].min

  pid = Process.spawn(env, [COMMAND, COMMAND], *ARGS, unsetenv_others: true, pgroup: true)
  managed = ManagedProcess.new(
    pid,
    on_unexpected_exit: lambda do |code, sig|
      next if $shutting_down
      sig_name = sig.nil? ? "null" : (Signal.signame(sig) || sig)
      warn "[hatch-run-hook] child process exited unexpectedly (code=#{code.nil? ? 'null' : code}, signal=#{sig_name}); exiting wrapper"
      exit!(code.is_a?(Integer) && code != 0 ? code : 1)
    end
  )
  STATE_MUTEX.synchronize { $child_proc = managed }

  begin
    wait_for_ready(managed, APP_HOST, APP_PORT, ready_timeout_ms)
    managed.arm_unexpected_exit!
  rescue StandardError => e
    managed.stop
    STATE_MUTEX.synchronize { $child_proc = nil if $child_proc == managed }
    raise e
  end
end

def extract_env_overrides(body)
  return {} unless body.is_a?(Hash)
  payload = body
  if body.key?("runHookPayload")
    raw_payload = body["runHookPayload"]
    return {} if raw_payload.nil? || raw_payload == ""
    raise JSON::ParserError, "runHookPayload must be a string" unless raw_payload.is_a?(String)
    trimmed = raw_payload.strip
    payload = trimmed.empty? ? {} : JSON.parse(trimmed)
  end
  return {} unless payload.is_a?(Hash) && payload["env"].is_a?(Hash)

  filtered = {}
  payload["env"].each do |key, value|
    if key.is_a?(String) &&
       value.is_a?(String) &&
       ENV_KEY_REGEX.match?(key) &&
       !RESERVED_ENV_KEYS.key?(key) &&
       !value.include?("\0")
      filtered[key] = value
    end
  end
  filtered
end

class PayloadTooLargeError < StandardError; end

def read_http_request(io)
  request_line = io.gets("\n", 8192)
  return nil if request_line.nil?
  parts = request_line.strip.split(" ", 3)
  return nil if parts.length < 2
  method, target = parts[0], parts[1]

  headers = {}
  loop do
    line = io.gets("\n", 8192)
    break if line.nil? || line == "\r\n" || line == "\n"
    idx = line.index(":")
    next unless idx
    headers[line[0...idx].strip.downcase] = line[(idx + 1)..].strip
  end

  if headers["expect"]&.downcase == "100-continue"
    io.write("HTTP/1.1 100 Continue\r\n\r\n")
  end

  body = +""
  if headers["transfer-encoding"]&.downcase&.include?("chunked")
    loop do
      size_line = io.gets("\n", 1024)
      raise EOFError, "Unexpected EOF in chunked body" if size_line.nil?
      chunk_size = Integer(size_line.split(";", 2).first.strip, 16)
      if chunk_size == 0
        loop do
          trailer = io.gets("\n", 1024)
          break if trailer.nil? || trailer == "\r\n" || trailer == "\n"
        end
        break
      end
      raise PayloadTooLargeError, "Payload too large" if body.bytesize + chunk_size > MAX_BODY_BYTES
      chunk = io.read(chunk_size)
      raise EOFError, "Incomplete chunk" if chunk.nil? || chunk.bytesize < chunk_size
      body << chunk
      io.read(2) # trailing CRLF
    end
  elsif headers.key?("content-length")
    len = Integer(headers["content-length"], 10)
    raise PayloadTooLargeError, "Payload too large" if len > MAX_BODY_BYTES
    if len > 0
      data = io.read(len)
      raise EOFError, "Incomplete request body" if data.nil? || data.bytesize < len
      body = data
    end
  end

  [method, target, body]
end

STATUS_TEXT = {
  200 => "OK",
  400 => "Bad Request",
  404 => "Not Found",
  405 => "Method Not Allowed",
  500 => "Internal Server Error"
}.freeze

def write_json_response(io, status, payload)
  json = JSON.generate(payload)
  reason = STATUS_TEXT[status] || "OK"
  io.write("HTTP/1.1 #{status} #{reason}\r\nContent-Type: application/json\r\nContent-Length: #{json.bytesize}\r\nConnection: close\r\n\r\n#{json}")
rescue StandardError
  nil
end

def handle_client(client)
  method, target, raw_body = read_http_request(client)
  return if method.nil?

  raw_path = (target || "/").split("?", 2).first
  hook_path = raw_path.start_with?("#{RUNTIME_PREFIX}/") ? raw_path.byteslice(RUNTIME_PREFIX.bytesize..) : raw_path

  if NOOP_HOOKS.key?(hook_path)
    write_json_response(client, 200, { ok: true })
    return
  end
  if hook_path != "/run"
    write_json_response(client, 404, { error: "Not Found" })
    return
  end
  if method != "POST"
    write_json_response(client, 405, { error: "Method Not Allowed" })
    return
  end

  env_vars =
    begin
      trimmed = raw_body.strip
      parsed = trimmed.empty? ? {} : JSON.parse(trimmed)
      extract_env_overrides(parsed)
    rescue StandardError
      write_json_response(client, 400, { error: "Invalid JSON body" })
      return
    end

  begin
    START_MUTEX.synchronize { start_with_env(env_vars) }
    write_json_response(client, 200, { ok: true })
  rescue StandardError => e
    warn "[hatch-run-hook] failed to start app: #{e.class}: #{e.message}"
    write_json_response(client, 500, { ok: false, error: e.message })
  end
rescue PayloadTooLargeError, ArgumentError, EOFError
  write_json_response(client, 400, { error: "Invalid JSON body" })
ensure
  begin
    client.close
  rescue StandardError
    nil
  end
end

server = TCPServer.new(HOOK_HOST, HOOK_PORT)
actual_port = server.addr[1]
puts "[hatch-run-hook] listening on http://#{HOOK_HOST}:#{actual_port}/run"

sig_reader, sig_writer = IO.pipe

%w[TERM INT].each do |sig|
  Signal.trap(sig) do
    $shutting_down = true
    begin
      sig_writer.write_nonblock(".")
    rescue StandardError
      nil
    end
  end
end

Thread.new do
  sig_reader.read(1)
  begin
    server.close
  rescue StandardError
    nil
  end
  rel = STATE_MUTEX.synchronize { $release_proc }
  rel&.stop
  ch = STATE_MUTEX.synchronize { $child_proc }
  ch&.stop
  exit 0
end

loop do
  client = server.accept
  Thread.new(client) { |c| handle_client(c) }
rescue IOError, Errno::EBADF
  break if $shutting_down
  raise
end

sleep

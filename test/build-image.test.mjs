import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const BUILD_SCRIPT = resolve("actions/deploy/build-microvm-image.sh");

async function setupFakeCli(dir, { dockerConfigJson = null, ecrConfigJson = null } = {}) {
  const binDir = join(dir, "bin");
  const stateDir = join(dir, "state");
  await execFileAsync("mkdir", ["-p", binDir, stateDir]);

  let configServer = null;
  let configUrl = "";
  if (ecrConfigJson) {
    configServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ config: ecrConfigJson }));
    });
    await new Promise((r) => configServer.listen(0, "127.0.0.1", r));
    configUrl = `http://127.0.0.1:${configServer.address().port}/config.json`;
  }

  // Stub `sleep` so polling completes immediately
  const sleepBin = join(binDir, "sleep");
  await writeFile(sleepBin, "#!/bin/sh\nexit 0\n");
  await chmod(sleepBin, 0o755);

  // Stub `docker`
  const dockerBin = join(binDir, "docker");
  if (dockerConfigJson) {
    await writeFile(
      dockerBin,
      `#!/bin/sh
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  cat <<'EOF'
${JSON.stringify(dockerConfigJson)}
EOF
  exit 0
fi
exit 1
`
    );
  } else {
    await writeFile(dockerBin, "#!/bin/sh\nexit 1\n");
  }
  await chmod(dockerBin, 0o755);

  // Stub `aws`
  const awsBin = join(binDir, "aws");
  await writeFile(
    awsBin,
    `#!/usr/bin/env node
import { copyFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const stateDir = ${JSON.stringify(stateDir)};
if (args[0] === "sts" && args[1] === "get-caller-identity") {
  process.stdout.write("123456789012\\n");
} else if (args[0] === "s3" && args[1] === "cp") {
  copyFileSync(args[2], stateDir + "/artifact.zip");
} else if (args[0] === "ecr" && args[1] === "batch-get-image") {
  if (args.includes("--accepted-media-types")) {
    console.error("Unexpected --accepted-media-types in batch-get-image:", args);
    process.exit(3);
  }
  const idArg = args[args.indexOf("--image-ids") + 1] || "";
  if (idArg.includes("indexdigest")) {
    process.stdout.write(JSON.stringify({
      manifests: [{ digest: "sha256:arm64child", platform: { architecture: "arm64", os: "linux" } }],
    }));
  } else {
    process.stdout.write(JSON.stringify({ config: { digest: "sha256:cfgblob" } }));
  }
} else if (args[0] === "ecr" && args[1] === "get-download-url-for-layer") {
  process.stdout.write(${JSON.stringify(configUrl)} + "\\n");
} else if (args[0] === "lambda-microvms" && args[1] === "get-microvm-image") {
  process.exit(1); // simulate new image creation
} else if (args[0] === "lambda-microvms" && args[1] === "create-microvm-image") {
  writeFileSync(stateDir + "/create-args.json", JSON.stringify(args));
  process.stdout.write("{}\\n");
} else if (args[0] === "lambda-microvms" && args[1] === "list-microvm-image-versions") {
  process.stdout.write("1\\tSUCCESSFUL\\tACTIVE\\n");
} else {
  console.error("Unexpected aws call:", args);
  process.exit(2);
}
`
  );
  await chmod(awsBin, 0o755);

  return {
    binDir,
    stateDir,
    close: () => (configServer ? new Promise((r) => configServer.close(r)) : Promise.resolve()),
  };
}

test("build-microvm-image.sh: wraps Rails image (Entrypoint + Cmd + non-root USER + WORKDIR), configures /ready & /run hooks, and wires hatch-exec", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hatch-build-img-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const cli = await setupFakeCli(dir, {
    dockerConfigJson: {
      User: "1000:1000",
      WorkingDir: "/rails",
      Entrypoint: ["/rails/bin/docker-entrypoint"],
      Cmd: ["./bin/rails", "server"],
    },
  });
  t.after(() => cli.close());

  const outputFile = join(dir, "github-output.txt");
  await execFileAsync(BUILD_SCRIPT, [], {
    env: {
      ...process.env,
      PATH: `${cli.binDir}:${process.env.PATH}`,
      AWS_REGION: "ap-northeast-1",
      IMAGE_NAME: "preview-pr-42",
      CONTAINER_IMAGE: "123456789012.dkr.ecr.ap-northeast-1.amazonaws.com/app-preview@sha256:deadbeef",
      LOCAL_IMAGE: "123456789012.dkr.ecr.ap-northeast-1.amazonaws.com/app-preview:pr-42-feat",
      ARTIFACT_BUCKET: "preview-artifacts",
      BUILD_ROLE_ARN: "arn:aws:iam::123456789012:role/microvm-build",
      ENVIRONMENT_JSON: JSON.stringify({
        HATCH_ENV_ID: "pr-42",
      }),
      GITHUB_SHA: "abcdef1234567",
      GITHUB_OUTPUT: outputFile,
    },
  });

  const ghOut = await readFile(outputFile, "utf8");
  assert.match(ghOut, /image_arn=arn:aws:lambda:ap-northeast-1:123456789012:microvm-image:preview-pr-42/);
  assert.match(ghOut, /image_version=1/);

  const createArgs = JSON.parse(await readFile(join(cli.stateDir, "create-args.json"), "utf8"));
  const hooksIdx = createArgs.indexOf("--hooks");
  assert.notEqual(hooksIdx, -1, "Expected --hooks to be passed automatically");
  assert.deepEqual(JSON.parse(createArgs[hooksIdx + 1]), {
    port: 9000,
    microvmImageHooks: { ready: "ENABLED", readyTimeoutInSeconds: 60 },
    microvmHooks: { run: "ENABLED", runTimeoutInSeconds: 60 },
  });

  const unpackDir = join(dir, "unpacked");
  await execFileAsync("unzip", ["-q", join(cli.stateDir, "artifact.zip"), "-d", unpackDir]);
  const dockerfile = await readFile(join(unpackDir, "Dockerfile"), "utf8");

  assert.match(dockerfile, /^FROM 123456789012\.dkr\.ecr\.ap-northeast-1\.amazonaws\.com\/app-preview@sha256:deadbeef/m);
  assert.match(dockerfile, /^USER root$/m);
  assert.match(dockerfile, /^COPY hatch-run-hook hatch-env\.sh hatch-exec \/opt\/hatch\/$/m);
  assert.doesNotMatch(dockerfile, /hatch-run-hook\.(mjs|rb)/);
  assert.match(dockerfile, /^ENV ENV=\/etc\/profile\.d\/hatch-env\.sh HATCH_WORKDIR="\/rails"$/m);
  assert.match(dockerfile, /^USER 1000:1000$/m);
  assert.match(dockerfile, /^ENTRYPOINT \["\/opt\/hatch\/hatch-run-hook","--"\]$/m);
  assert.match(dockerfile, /^CMD \["\/rails\/bin\/docker-entrypoint","\.\/*bin\/rails","server"\]$/m);

  // Verify the packaged hatch-run-hook is a real ELF binary (linux/arm64 built from Go source)
  const binHeader = (await readFile(join(unpackDir, "hatch-run-hook"))).subarray(0, 4);
  assert.deepEqual([...binHeader], [0x7f, 0x45, 0x4c, 0x46]);

  // Verify generated hatch-exec loads HATCH_ENV_FILE and runs target command (simulating `ctr task exec ... hatch-exec bin/rails console`)
  const runtimeEnv = join(dir, "runtime-env.sh");
  await writeFile(runtimeEnv, "export SECRET_TOKEN='from-config-var'\n");
  const { stdout } = await execFileAsync(
    join(unpackDir, "hatch-exec"),
    [process.execPath, "-e", "process.stdout.write(JSON.stringify({ token: process.env.SECRET_TOKEN, cwd: process.cwd() }))"],
    {
      cwd: "/",
      env: { ...process.env, HATCH_ENV_FILE: runtimeEnv, HATCH_WORKDIR: unpackDir },
    }
  );
  // The temporary directory can sit behind a symlink (/var -> /private/var on macOS), and cwd reports the real path.
  assert.deepEqual(JSON.parse(stdout), { token: "from-config-var", cwd: await realpath(unpackDir) });
});

test("build-microvm-image.sh: ECR fallback preserves base ENV and 3-element Entrypoint+Cmd, supports HATCH_RUN_HOOK_BIN, and honors WRAP_RUN_HOOK=false", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hatch-build-ecr-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fakePrebuilt = join(dir, "prebuilt-hook");
  await writeFile(fakePrebuilt, "#!/bin/sh\nexit 0\n");
  await chmod(fakePrebuilt, 0o755);

  const cli = await setupFakeCli(dir, {
    dockerConfigJson: null,
    ecrConfigJson: {
      User: "",
      WorkingDir: "/app",
      Env: ["PATH=/usr/local/bin:/usr/bin:/bin", "ENV=production"],
      Entrypoint: ["/bin/sh", "-c", 'exec "$0" "$@"'],
      Cmd: ["bundle", "exec", "puma", "-p", "8080", "--tag", "hatch-run-hook-test"],
    },
  });
  t.after(() => cli.close());

  await execFileAsync(BUILD_SCRIPT, [], {
    env: {
      ...process.env,
      PATH: `${cli.binDir}:${process.env.PATH}`,
      AWS_REGION: "ap-northeast-1",
      IMAGE_NAME: "preview-pr-99",
      CONTAINER_IMAGE: "123456789012.dkr.ecr.ap-northeast-1.amazonaws.com/org/rails-app@sha256:indexdigest",
      ARTIFACT_BUCKET: "preview-artifacts",
      BUILD_ROLE_ARN: "arn:aws:iam::123456789012:role/microvm-build",
      HATCH_RUN_HOOK_BIN: fakePrebuilt,
      HATCH_HOOK_PORT: "9100",
      GITHUB_OUTPUT: join(dir, "out1.txt"),
    },
  });

  const createArgs1 = JSON.parse(await readFile(join(cli.stateDir, "create-args.json"), "utf8"));
  assert.equal(JSON.parse(createArgs1[createArgs1.indexOf("--hooks") + 1]).port, 9100);

  const unpack1 = join(dir, "unpack1");
  await execFileAsync("unzip", ["-q", join(cli.stateDir, "artifact.zip"), "-d", unpack1]);
  const df1 = await readFile(join(unpack1, "Dockerfile"), "utf8");
  assert.match(df1, /^ENTRYPOINT \["\/opt\/hatch\/hatch-run-hook","--"\]$/m);
  assert.match(
    df1,
    /^CMD \["\/bin\/sh","-c","exec \\"\$0\\" \\"\$@\\"","bundle","exec","puma","-p","8080","--tag","hatch-run-hook-test"\]$/m
  );
  assert.doesNotMatch(df1, /ENV=\/etc\/profile\.d\/hatch-env\.sh/, "Must not overwrite base image ENV=production");
  assert.match(df1, /^ENV HATCH_WORKDIR="\/app" HATCH_HOOK_PORT=9100$/m);
  assert.equal((df1.match(/^USER /gm) || []).length, 1); // Only initial USER root since base User was empty
  assert.equal(await readFile(join(unpack1, "hatch-run-hook"), "utf8"), "#!/bin/sh\nexit 0\n");

  // WRAP_RUN_HOOK=false omits wrapper and --hooks
  await execFileAsync(BUILD_SCRIPT, [], {
    env: {
      ...process.env,
      PATH: `${cli.binDir}:${process.env.PATH}`,
      AWS_REGION: "ap-northeast-1",
      IMAGE_NAME: "preview-pr-100",
      CONTAINER_IMAGE: "123456789012.dkr.ecr.ap-northeast-1.amazonaws.com/org/rails-app@sha256:indexdigest",
      ARTIFACT_BUCKET: "preview-artifacts",
      BUILD_ROLE_ARN: "arn:aws:iam::123456789012:role/microvm-build",
      WRAP_RUN_HOOK: "false",
      GITHUB_OUTPUT: join(dir, "out2.txt"),
    },
  });

  const createArgs2 = JSON.parse(await readFile(join(cli.stateDir, "create-args.json"), "utf8"));
  assert.equal(createArgs2.includes("--hooks"), false);
  const unpack2 = join(dir, "unpack2");
  await execFileAsync("unzip", ["-q", join(cli.stateDir, "artifact.zip"), "-d", unpack2]);
  const df2 = await readFile(join(unpack2, "Dockerfile"), "utf8");
  assert.doesNotMatch(df2, /hatch-run-hook/);
});

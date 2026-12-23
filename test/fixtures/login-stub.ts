import fs from "node:fs";
import path from "node:path";

export interface LoginStubOutput {
  stream: "stdout" | "stderr";
  text: string;
  delayMs?: number;
}

export interface LoginStubOptions {
  dir: string;
  statusExit?: number;
  loginExit?: number;
  startedPath?: string;
  releasePath?: string;
  tokenPath?: string;
  tokenContent?: string;
  extraFiles?: Array<{ path: string; content: string }>;
  envLogPath?: string;
  outputs?: LoginStubOutput[];
  codePath?: string;
}

export interface LoginStub {
  bin: string;
  log: string;
}

// Cross-platform `agy login` stub. The Node script owns behavior so tests on
// Windows do not depend on an extensionless shell script.
export function createLoginStub(options: LoginStubOptions): LoginStub {
  const dir = options.dir;
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, "login-calls.log");
  const script = path.join(dir, "agy-login-stub.mjs");
  const statusExit = options.statusExit ?? 0;
  const loginExit = options.loginExit ?? 0;
  const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
  const bin = path.join(dir, process.platform === "win32" ? "agy-login-stub.cmd" : "agy-login-stub");
  if (!options.startedPath && !options.releasePath && !options.tokenPath && !options.extraFiles?.length && !options.envLogPath && !options.outputs?.length && !options.codePath) {
    if (process.platform === "win32") {
      fs.writeFileSync(bin, [
        "@echo off",
        `>>"${log}" echo %*`,
        'if "%1"=="login" if "%2"=="--status" exit /b ' + statusExit,
        `exit /b ${loginExit}`,
        "",
      ].join("\r\n"));
    } else {
      fs.writeFileSync(bin, [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> ${quote(log)}`,
        `if [ "$1" = "login" ] && [ "$2" = "--status" ]; then exit ${statusExit}; fi`,
        `exit ${loginExit}`,
        "",
      ].join("\n"), { mode: 0o755 });
    }
    return { bin, log };
  }
  const lines = [
    'import fs from "node:fs";',
    'import path from "node:path";',
    "const args = process.argv.slice(2);",
    `fs.appendFileSync(${JSON.stringify(log)}, args.join(" ") + "\\n");`,
    'const status = args[0] === "login" && args.includes("--status");',
    'const login = args[0] === "login" && !status;',
  ];
  if (options.envLogPath) {
    lines.push(`fs.writeFileSync(${JSON.stringify(options.envLogPath)}, JSON.stringify({ HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, GEMINI_HOME: process.env.GEMINI_HOME, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, AGY_ACP_FORCE_FILE_STORAGE: process.env.AGY_ACP_FORCE_FILE_STORAGE }));`);
  }
  if (options.startedPath) {
    lines.push(`if (login) fs.writeFileSync(${JSON.stringify(options.startedPath)}, "started");`);
  }
  for (const output of options.outputs ?? []) {
    if (output.delayMs) {
      lines.push(`if (login) await new Promise(resolve => setTimeout(resolve, ${output.delayMs}));`);
    }
    lines.push(`if (login) process.${output.stream}.write(${JSON.stringify(output.text)});`);
  }
  if (options.codePath) {
    lines.push("if (login) {");
    lines.push('  let input = "";');
    lines.push('  process.stdin.setEncoding("utf8");');
    lines.push("  for await (const chunk of process.stdin) {");
    lines.push("    input += chunk;");
    lines.push('    if (input.includes("\\n")) break;');
    lines.push("  }");
    lines.push(`  fs.writeFileSync(${JSON.stringify(options.codePath)}, input);`);
    lines.push("}");
  }
  if (options.releasePath) {
    lines.push(`while (login && !fs.existsSync(${JSON.stringify(options.releasePath)})) await new Promise(resolve => setTimeout(resolve, 10));`);
  }
  if (options.tokenPath) {
    lines.push(`if (login) { fs.mkdirSync(path.dirname(${JSON.stringify(options.tokenPath)}), { recursive: true }); fs.writeFileSync(${JSON.stringify(options.tokenPath)}, ${JSON.stringify(options.tokenContent ?? "")}); }`);
  }
  for (const file of options.extraFiles ?? []) {
    lines.push(`if (login) { fs.mkdirSync(path.dirname(${JSON.stringify(file.path)}), { recursive: true }); fs.writeFileSync(${JSON.stringify(file.path)}, ${JSON.stringify(file.content)}); }`);
  }
  lines.push(`process.exit(status ? ${statusExit} : ${loginExit});`);
  fs.writeFileSync(script, lines.join("\n") + "\n");
  if (process.platform === "win32") {
    fs.writeFileSync(bin, `@echo off\r\n"${process.execPath}" "${script}" %*\r\nexit /b %ERRORLEVEL%\r\n`);
  } else {
    fs.writeFileSync(bin, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`, { mode: 0o755 });
  }
  return { bin, log };
}

// Wait for a file the login stub creates without polling timers.
export function watchForFile(file: string): { promise: Promise<void>; close: () => void } {
  let watcher: fs.FSWatcher | undefined;
  let closed = false;
  let resolvePromise!: () => void;
  let rejectPromise!: (error: Error) => void;
  const promise = new Promise<void>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  const close = () => {
    if (closed) return;
    closed = true;
    watcher?.close();
  };
  if (fs.existsSync(file)) {
    close();
    resolvePromise();
    return { promise, close };
  }
  watcher = fs.watch(path.dirname(file), () => {
    if (!fs.existsSync(file)) return;
    close();
    resolvePromise();
  });
  watcher.on("error", error => {
    close();
    rejectPromise(error);
  });
  if (fs.existsSync(file)) {
    close();
    resolvePromise();
  }
  return { promise, close };
}

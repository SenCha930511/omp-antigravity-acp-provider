// A fixture agent that exits only after ACP stdin reaches EOF, mirroring
// PyInstaller's onefile bootloader: a signal is not a clean shutdown.
import fs from "node:fs";

const [ready, marker] = process.argv.slice(2);
process.on("SIGTERM", () => {});
process.stdin.on("data", () => {});
process.stdin.on("end", () => {
  setTimeout(() => {
    fs.writeFileSync(marker, "eof");
    process.exit(0);
  }, 250);
});
fs.writeFileSync(ready, "ready");

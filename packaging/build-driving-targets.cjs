// Compile the Windows GDI stimulus helper using the framework shipped with Windows.
if (process.platform === "win32") {
  const fs = require("node:fs");
  const path = require("node:path");
  const { execFileSync } = require("node:child_process");
  const root = path.resolve(__dirname, "..");
  const out = path.join(root, "build", "driving-targets.exe");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const csc = path.join(process.env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  execFileSync(csc, ["/nologo", "/target:exe", "/optimize+", "/platform:x64", "/reference:System.Windows.Forms.dll",
    "/resource:" + path.join(root, "renderer/src/game/windway/driving-arrow.points.txt") + ",DrivingArrow",
    "/out:" + out, path.join(root, "desktop", "native", "DrivingTargets.cs")], { stdio: "inherit", windowsHide: true });
}

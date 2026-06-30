const { exec } = require("child_process");
const { spawn } = require("child_process");

const key = process.env.DEEPSEEK_API_KEY;
if (!key) {
  console.error("DEEPSEEK_API_KEY not set");
  process.exit(1);
}
console.log("Starting proxy with key:", key.substring(0, 8) + "...");

const p = spawn("node", ["proxy.js"], {
  env: { ...process.env, DEEPSEEK_API_KEY: key },
  stdio: "inherit"
});
p.on("exit", (code) => process.exit(code));

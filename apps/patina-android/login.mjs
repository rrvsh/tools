// Keep all provider secrets in the Pi process. Only the device challenge reaches Android.
import { openaiCodexOAuth } from "./node_modules/@earendil-works/pi-ai/dist/auth/oauth/openai-codex.js";
import { writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
try {
  const credential = await openaiCodexOAuth.login({
    signal: AbortSignal.timeout(900000),
    async prompt(request) {
      if (request.type !== "select" || !request.options.some(o => o.id === "device_code")) throw Error();
      return "device_code";
    },
    notify(event) {
      if (event.type !== "device_code" || event.verificationUri !== "https://auth.openai.com/codex/device") throw Error();
      console.log(JSON.stringify({code:event.userCode}));
    }
  });
  if (credential.type !== "oauth" || !credential.access || !credential.refresh) throw Error();
  const file = join(process.env.PI_CODING_AGENT_DIR,"auth.json");
  const tmp = file + "." + crypto.randomUUID();
  await writeFile(tmp, JSON.stringify({"openai-codex":credential}), {mode:0o600,flag:"wx"});
  await rename(tmp,file);
  console.log(JSON.stringify({ok:true}));
} catch {
  process.exitCode = 1;
}

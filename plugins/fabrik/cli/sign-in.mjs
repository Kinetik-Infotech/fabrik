#!/usr/bin/env node
import process, { stdin, stdout, stderr, argv } from "node:process";
import { options, ownerSignIn, signIn } from "./lib/sign-in-flow.mjs";
import { HIDDEN_HINT } from "./management.mjs";

let ahead = "";

function ask(prompt, hidden = false) {
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") throw new Error("sign-in needs an interactive terminal.");
  stdin.setEncoding("utf-8");
  stdin.setRawMode(true);
  stdout.write(hidden ? `${HIDDEN_HINT}\n${prompt}` : prompt);
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (error, answer) => {
      stdin.off("data", take);
      stdin.off("end", closed);
      stdin.setRawMode(false);
      stdin.pause();
      error ? reject(error) : resolve(answer);
    };
    const take = chunk => {
      const text = ahead + chunk;
      ahead = "";
      for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (char === "\r" || char === "\n") {
          ahead = text.slice(text[i + 1] === "\n" && char === "\r" ? i + 2 : i + 1);
          stdout.write("\n");
          return finish(null, value.trim());
        }
        if (char === "\u0003") return finish(new Error("cancelled."));
        if (char === "\u007f" || char === "\b") {
          if (value && !hidden) stdout.write("\b \b");
          value = value.slice(0, -1);
        } else {
          value += char;
          if (!hidden) stdout.write(char);
        }
      }
    };
    const closed = () => finish(new Error("input closed."));
    stdin.on("data", take);
    stdin.on("end", closed);
    stdin.resume();
    if (ahead) take("");
  });
}

try {
  const given = options(argv.slice(2));
  await (given.owner ? ownerSignIn : signIn)(given, ask, line => stdout.write(`${line}\n`));
  process.exitCode = 0;
} catch (err) {
  stderr.write(`Sign-in stopped: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
}

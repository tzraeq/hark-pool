#!/usr/bin/env node
// Bulk-create hark.com accounts and append them to accounts.json.
//
//   node bulk.js --count 5 --concurrency 2
//   node bulk.js --count 3 --connect http://localhost:20128
//   node bulk.js --count 3 --inbox omm --omm-base-url https://mail.example.com --omm-token TOKEN
//   node bulk.js --start-mail user@outlook.com --count 0 --inbox omm --omm-base-url URL --omm-token TOKEN
//   blacklist.txt in the working directory: one OMM email address per line
//
// Each run appends, so the pool can be grown over multiple runs.

import { readFile, writeFile, appendFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { createAccount } from "./register.js";
import { runWithProxy, maskProxy } from "./proxyfetch.js";
import { OutlookMailManagerClient } from "./outlook-mail-manager.js";
import { createOmmMailboxProvider } from "./omm-inbox.js";

function loadProxies(file) {
  if (!file || !existsSync(file)) return [];
  try {
    return readFileSync(file, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
  } catch {
    return [];
  }
}

function loadBlacklist(file = "blacklist.txt") {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((email) => email.trim())
    .filter(Boolean);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const eq = a.match(/^--([^=]+)=(.*)$/);
    if (eq) {
      out[eq[1]] = eq[2];
    } else {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        out[key] = next;
        i++;
      } else {
        out[key] = true;
      }
    }
  }
  return out;
}

async function loadAccounts(file) {
  if (!existsSync(file)) return [];
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return [];
  }
}

async function withRetries(fn, { attempts = 3, baseDelay = 5000, label = "" } = {}) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      console.error(`  [retry ${i}/${attempts}] ${label}: ${e.message}`);
      if (i < attempts) await sleep(baseDelay * i);
    }
  }
  throw lastErr;
}

async function run() {
  const args = parseArgs(process.argv.slice(2));
  let count = parseInt(args.count || "1", 10);
  const concurrency = Math.max(1, parseInt(args.concurrency || "2", 10));
  const outFile = args.out || "accounts.json";
  const domain = args.domain;
  const birthday = args.birthday || "1995-06-15";
  const fixedPassword = args.password || process.env.HARK_PASSWORD;
  const connectUrl = args.connect;
  const ommBaseUrl = args["omm-base-url"] || args["base-url"] || process.env.OMM_BASE_URL;
  const ommToken = args["omm-token"] || args.token || process.env.OMM_API_TOKEN;
  if (!Number.isInteger(count) || count < 0) {
    throw new Error("--count must be a non-negative integer");
  }
  if (args["start-mail"] !== undefined && typeof args["start-mail"] !== "string") {
    throw new Error("--start-mail requires an email address");
  }
  const startMail = args["start-mail"]?.trim() || "";
  const inboxMode = String(
    args.inbox || (ommBaseUrl || ommToken ? "omm" : "mail.tm")
  ).toLowerCase();
  if (!new Set(["omm", "mail.tm"]).has(inboxMode)) {
    throw new Error("--inbox must be 'omm' or 'mail.tm'");
  }
  if (inboxMode === "omm" && (!ommBaseUrl || !ommToken)) {
    throw new Error("OMM requires --omm-base-url and --omm-token (or --base-url and --token)");
  }
  if (inboxMode !== "omm" && (ommBaseUrl || ommToken)) {
    throw new Error("OMM URL/token options require --inbox omm");
  }
  if (inboxMode !== "omm" && (startMail || count === 0)) {
    throw new Error("--start-mail and --count 0 require --inbox omm");
  }
  const proxies = loadProxies(args.proxies || args["proxy-file"]);
  if (proxies.length) {
    console.log(`Loaded ${proxies.length} proxies (round-robin per account)`);
  }

  const accounts = await loadAccounts(outFile);
  const startLen = accounts.length;
  const blacklist = inboxMode === "omm" ? loadBlacklist() : [];
  if (blacklist.length) console.log(`Loaded ${blacklist.length} blacklisted mailbox(es)`);
  const mailboxProvider =
    inboxMode === "omm"
      ? createOmmMailboxProvider(
          new OutlookMailManagerClient({ baseUrl: ommBaseUrl, apiToken: ommToken }),
          {
            startMail,
            excludedAccounts: [
              ...accounts.map((account) => account.email).filter(Boolean),
              ...blacklist,
            ],
          }
        )
      : undefined;
  if (mailboxProvider) {
    const availableCount = await mailboxProvider.availableCount();
    if (count === 0) {
      count = availableCount;
    } else if (count > availableCount) {
      throw new Error(`requested ${count} accounts, but only ${availableCount} are available`);
    }
    console.log("Using outlook-mail-manager inbox");
  }
  console.log(`Creating ${count} Hark account(s), concurrency=${concurrency} -> ${outFile}`);

  let next = 0;
  let ok = 0;
  let fail = 0;

  async function worker(id) {
    while (true) {
      const idx = next++;
      if (idx >= count) return;
      const label = `#${idx + 1}`;
      const proxy = proxies.length ? proxies[idx % proxies.length] : null;
      console.log(`[${label}] worker ${id}: starting${proxy ? ` via ${maskProxy(proxy)}` : ""}`);
      try {
        const acct = await withRetries(
          () =>
            runWithProxy(proxy, () =>
              createAccount({
                domain,
                birthday,
                password: fixedPassword,
                localpart: "hark",
                mailboxProvider,
                onStep: (s) => console.log(`  [${label}] ${s}`),
              })
            ),
          { label, attempts: 3 }
        );
        accounts.push(acct);
        await writeFile(outFile, JSON.stringify(accounts, null, 2));
        ok++;
        console.log(`[${label}] OK ${acct.email} (token ${String(acct.sessionToken).slice(0, 12)}...)`);
      } catch (e) {
        fail++;
        console.error(`[${label}] FAILED: ${e.message}`);
      }
      // Be polite to the inbox service and Hark.
      await sleep(1500);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, count) }, (_, i) => worker(i + 1)));

  console.log(`\nDone. +${ok} created, ${fail} failed. Pool now ${accounts.length} accounts (${outFile}).`);

  if (connectUrl) {
    const { connectViaAdapter } = await import("./connect-9router.js");
    const adapterUrl = args.adapter || "http://localhost:8790";
    await connectViaAdapter(accounts, {
      base: connectUrl,
      password: args["9router-password"] || "123456",
      adapterUrl,
    });
  }
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});

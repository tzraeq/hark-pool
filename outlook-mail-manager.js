// Minimal REST client for the outlook-mail-manager API (Node.js >= 18).
// Pass the service origin, e.g. https://mail.example.com, and an API token.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export class OutlookMailManagerError extends Error {
  constructor(status, body) {
    const detail =
      body && typeof body === "object"
        ? body.message || body.error || JSON.stringify(body)
        : body;
    super(`outlook-mail-manager request failed (${status})${detail ? `: ${detail}` : ""}`);
    this.name = "OutlookMailManagerError";
    this.status = status;
    this.body = body;
  }
}

export class OutlookMailManagerClient {
  constructor({ baseUrl, apiToken } = {}) {
    if (!baseUrl) throw new TypeError("baseUrl is required");
    if (!apiToken) throw new TypeError("apiToken is required");

    this.apiBaseUrl = new URL("/api/v1/", baseUrl);
    this.apiToken = apiToken;
  }

  async request(url) {
    const response = await fetch(url, {
      method: "GET",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${this.apiToken}`,
      },
    });
    const text = await response.text();
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    if (!response.ok) throw new OutlookMailManagerError(response.status, body);
    return body;
  }

  listAccounts() {
    return this.request(new URL("accounts", this.apiBaseUrl));
  }

  listMessages({ account, limit = 20 } = {}) {
    if (!account) throw new TypeError("account is required");
    const url = new URL("messages", this.apiBaseUrl);
    url.searchParams.set("account", account);
    url.searchParams.set("limit", String(limit));
    return this.request(url);
  }

  getMessage(publicId) {
    if (!publicId) throw new TypeError("publicId is required");
    return this.request(
      new URL(`messages/${encodeURIComponent(publicId)}`, this.apiBaseUrl)
    );
  }
}

const CLI_USAGE = `Usage:
  node outlook-mail-manager.js --base-url <service-url> --token <api-token> accounts
  node outlook-mail-manager.js --base-url <service-url> --token <api-token> messages --account <email> [--limit <number>]
  node outlook-mail-manager.js --base-url <service-url> --token <api-token> message --public-id <id>
`;

function parseCliArgs(argv) {
  const options = {};
  const positional = [];
  const allowed = new Set(["base-url", "token", "account", "limit", "public-id"]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }

    const equalsAt = arg.indexOf("=");
    const name = arg.slice(2, equalsAt < 0 ? undefined : equalsAt);
    if (!allowed.has(name)) throw new Error(`unknown option: --${name}`);
    const value =
      equalsAt >= 0 ? arg.slice(equalsAt + 1) : argv[++i];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`missing value for --${name}`);
    }
    options[name] = value;
  }

  if (positional.length !== 1) {
    throw new Error("specify one command: accounts, messages, or message");
  }
  options.command = positional[0];
  return options;
}

async function runCli(argv) {
  const args = parseCliArgs(argv);
  if (args.help) {
    process.stdout.write(CLI_USAGE);
    return;
  }
  if (!args["base-url"]) throw new Error("--base-url is required");
  if (!args.token) throw new Error("--token is required");

  const client = new OutlookMailManagerClient({
    baseUrl: args["base-url"],
    apiToken: args.token,
  });
  let result;
  switch (args.command) {
    case "accounts":
      result = await client.listAccounts();
      break;
    case "messages":
      result = await client.listMessages({ account: args.account, limit: args.limit });
      break;
    case "message":
      result = await client.getMessage(args["public-id"]);
      break;
    default:
      throw new Error(`unknown command: ${args.command}\n${CLI_USAGE}`);
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  runCli(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

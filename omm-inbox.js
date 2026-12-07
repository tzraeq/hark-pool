const MAGIC_RE =
  /https:\/\/auth\.hark\.com\/api\/auth\/magic-link\/verify\?[^\s"'<>)\]]+/;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function collection(payload, keys, label) {
  let value = payload;
  for (let depth = 0; depth < 3; depth++) {
    if (Array.isArray(value)) return value;
    if (!value || typeof value !== "object") break;
    for (const key of keys) {
      if (Array.isArray(value[key])) return value[key];
    }
    value = value.data;
  }
  throw new Error(`unexpected OMM ${label} response (expected a list)`);
}

function accountAddress(account) {
  if (typeof account === "string") return account;
  if (!account || typeof account !== "object") return null;
  const nested = typeof account.account === "object" ? account.account : {};
  return (
    account.email ||
    account.address ||
    (typeof account.account === "string" ? account.account : null) ||
    account.username ||
    account.mailbox?.email ||
    account.mailbox?.address ||
    nested.email ||
    nested.address ||
    null
  );
}

function publicId(message) {
  return message?.public_id || message?.publicId || null;
}

function magicLink(message) {
  const content = typeof message === "string" ? message : JSON.stringify(message);
  const match = content.match(MAGIC_RE);
  return match?.[0].replace(/[)\]]+$/, "") || null;
}

export function createOmmMailboxProvider(
  client,
  {
    excludedAccounts = [],
    startMail = "",
    timeoutMs = 180000,
    intervalMs = 10000,
    limit = 20,
  } = {}
) {
  let accountsPromise;
  let nextAccount = 0;
  const normalizedStartMail = startMail.trim().toLowerCase();
  const excluded = new Set(excludedAccounts.map((email) => email.toLowerCase()));
  const knownMessages = new Map();

  async function loadAccounts() {
    const accounts = collection(
      await client.listAccounts(),
      ["accounts", "items", "results", "hydra:member"],
      "accounts"
    );
    return accounts
      .map((account) => ({ account, address: accountAddress(account) }))
      .filter(({ account, address }) => {
        const status =
          typeof account?.status === "string" ? account.status.toLowerCase() : null;
        return (
          typeof address === "string" &&
          (!status || status === "active") &&
          !excluded.has(address.toLowerCase())
        );
      });
  }

  async function availableAccounts() {
    accountsPromise ||= loadAccounts();
    const accounts = await accountsPromise;
    if (!normalizedStartMail) return accounts;
    const startIndex = accounts.findIndex(
      ({ address }) => address.toLowerCase() === normalizedStartMail
    );
    if (startIndex < 0) {
      throw new Error(`start-mail is not an active, unused OMM account: ${startMail}`);
    }
    return accounts.slice(startIndex);
  }

  return {
    async availableCount() {
      return (await availableAccounts()).length;
    },

    async createMailbox() {
      const accounts = await availableAccounts();
      const selected = accounts[nextAccount++];
      if (!selected) throw new Error("OMM has no unused Outlook accounts available");

      const messages = collection(
        await client.listMessages({ account: selected.address, limit }),
        ["messages", "items", "results", "hydra:member"],
        "messages"
      );
      knownMessages.set(
        selected.address,
        new Set(messages.map(publicId).filter(Boolean))
      );
      return {
        address: selected.address,
        password: null,
        token: null,
        id: selected.account?.public_id || selected.account?.id || null,
      };
    },

    async waitForMagicLink(
      address,
      {
        log = () => {},
        since = 0,
        timeoutMs: waitTimeoutMs = timeoutMs,
        intervalMs: waitIntervalMs = intervalMs,
      } = {}
    ) {
      const deadline = Date.now() + waitTimeoutMs;
      const seen = knownMessages.get(address) || new Set();
      let attempt = 0;
      let lastError = null;

      while (Date.now() < deadline) {
        attempt++;
        try {
          const messages = collection(
            await client.listMessages({ account: address, limit }),
            ["messages", "items", "results", "hydra:member"],
            "messages"
          );
          log(`OMM poll ${attempt}: ${messages.length} message(s)`);
          for (const item of messages) {
            const id = publicId(item);
            if (!id || seen.has(id)) continue;
            const receivedAt = Date.parse(item.received_at || item.date || "");
            if (since && Number.isFinite(receivedAt) && receivedAt < since - 120000) {
              seen.add(id);
              continue;
            }
            let full;
            try {
              full = await client.getMessage(id);
            } catch (error) {
              log(`OMM poll ${attempt}: message ${id} fetch failed: ${error.message}`);
              continue;
            }
            seen.add(id);
            const url = magicLink(full);
            if (url) return url;
          }
        } catch (error) {
          lastError = error;
          log(`OMM poll ${attempt}: error ${error.message}`);
        }
        await sleep(waitIntervalMs);
      }

      throw new Error(
        `timed out waiting for the Hark magic-link email${lastError ? ` (last error: ${lastError.message})` : ""}`
      );
    },
  };
}

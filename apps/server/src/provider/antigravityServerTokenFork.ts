// oxlint-disable effecttsgo/node-builtin-import -- Effect's Crypto has no createHmac.
import * as NodeCrypto from "node:crypto";

const tokenKey = NodeCrypto.randomBytes(32);

/** The local-server token of the agy process that writes `logFile`. */
export const antigravityServerToken = (logFile: string) =>
  NodeCrypto.createHmac("sha256", tokenKey).update(logFile).digest("hex");

/**
 * agy 1.6 refuses local requests without the token its parent chose. Antigravity's desktop app
 * passes it in this variable too; agy keeps it from the agent's shells, and older agy ignores it.
 */
export const antigravityServerTokenEnvironment = (logFile: string | undefined) =>
  logFile === undefined ? {} : { ANTIGRAVITY_SERVER_CSRF_TOKEN: antigravityServerToken(logFile) };

/** Every spawn gets a token of its own, which must not keep threads from sharing one process. */
export const withoutAntigravityServerToken = ({
  ANTIGRAVITY_SERVER_CSRF_TOKEN: _token,
  ...environment
}: NodeJS.ProcessEnv): NodeJS.ProcessEnv => environment;

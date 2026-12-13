import { request } from "node:http";
import Fastify from "fastify";
import type { Attester, Binding, BindReceipt, LinkStatus } from "./attester.js";
import { paused } from "./attester.js";
import { ApiError, busyError, unfundedError } from "./errors.js";
import { GasPriceTooHighError, isUnfunded, TxError } from "./chain/types.js";
import { bindRejectionReason, bindRejectionMessage } from "./bot/core.js";

// Only two operations are exposed on a private, filesystem-protected Unix
// socket. No caller-supplied transaction, method, chain or signing key.
export function signerApp(service: Attester, network: string) {
  const app = Fastify({ logger: false, bodyLimit: 4096 });
  app.addHook("onRequest", async req => {
    if (req.headers["x-flick-network"] !== network) throw paused();
  });
  app.get("/status", async () => service.status());
  app.post<{ Body: Binding }>("/bind", async req => service.bind(req.body));
  app.setErrorHandler((e, _req, reply) => {
    let err = paused();
    if (e instanceof ApiError) err = e;
    else if (e instanceof GasPriceTooHighError) err = new ApiError(503, "gas_price_high", "Network fees are unusually high.");
    else if (e instanceof TxError && isUnfunded(e.chainMessage)) err = unfundedError();
    else if (e instanceof TxError && e.vmPanic) {
      err = new ApiError(409, "bind_rejected", bindRejectionMessage(e.chainMessage), bindRejectionReason(e.chainMessage));
    } else if (e instanceof TxError) err = busyError();
    return reply.code(err.status).send({ code: err.code, error: err.message, reason: err.reason });
  });
  return app;
}

export class SignerClient implements Attester {
  constructor(private socketPath: string, private network: string) {}
  status() { return this.call<LinkStatus>("/status"); }
  bind(input: Binding) { return this.call<BindReceipt>("/bind", input); }

  private call<T>(path: string, input?: Binding): Promise<T> {
    return new Promise((resolve, reject) => {
      const req = request({
        socketPath: this.socketPath, path, method: input ? "POST" : "GET",
        headers: { "x-flick-network": this.network, "content-type": "application/json" },
        signal: AbortSignal.timeout(input ? 55_000 : 6000),
      }, res => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (data: string) => {
          body += data;
          if (body.length > 8192) res.destroy(paused());
        });
        res.on("error", () => reject(paused()));
        res.on("end", () => {
          try {
            const data = JSON.parse(body);
            if (res.statusCode === 200) resolve(data);
            else if (data.code && data.error) reject(new ApiError(res.statusCode ?? 503, data.code, data.error, data.reason));
            else reject(paused());
          } catch { reject(paused()); }
        });
      });
      req.on("error", () => reject(paused()));
      req.end(input ? JSON.stringify(input) : undefined);
    });
  }
}

import { exports } from "cloudflare:workers";
import { createRequestHandler } from "react-router";
import {
  createAuthErrorResponse,
  isSameHostOrigin,
  verifyRoomToken,
} from "../app/lib/auth";

export { Classroom } from "./classroom";

const requestHandler = createRequestHandler(
  () => import("virtual:react-router/server-build"),
  import.meta.env.MODE,
);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // /ws は React Router に渡す前に認証・Origin・Upgrade を検証し、Durable Object へ転送する
    if (url.pathname === "/ws") {
      const auth = await verifyRoomToken(env.ROOM_TOKEN, url.searchParams.get("token"));
      if (auth !== "ok") {
        return createAuthErrorResponse(auth);
      }

      const upgradeHeader = request.headers.get("Upgrade");
      if (!upgradeHeader || upgradeHeader.toLowerCase() !== "websocket") {
        return new Response("Upgrade Required", {
          status: 426,
          headers: {
            Upgrade: "websocket",
            "Content-Type": "text/plain; charset=utf-8",
          },
        });
      }

      if (!isSameHostOrigin(request.headers.get("Origin"), url)) {
        return new Response("Forbidden", {
          status: 403,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }

      const id = exports.Classroom.idFromName("main");
      const stub = exports.Classroom.get(id);
      return stub.fetch(request);
    }

    return requestHandler(request);
  },
} satisfies ExportedHandler<Env>;

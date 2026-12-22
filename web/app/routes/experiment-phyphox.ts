import { env } from "cloudflare:workers";
import { createAuthErrorResponse, verifyRoomToken } from "~/lib/auth";
import { buildPhyphoxExperimentXml } from "~/lib/phyphox";
import type { Route } from "./+types/experiment-phyphox";

export async function loader({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const token = url.searchParams.get("token");
  const auth = await verifyRoomToken(env.ROOM_TOKEN, token);

  if (auth !== "ok") {
    return createAuthErrorResponse(auth);
  }

  const xml = buildPhyphoxExperimentXml({
    origin: url.origin,
    token: token ?? "",
  });

  return new Response(xml, {
    status: 200,
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Content-Disposition": 'inline; filename="experiment.phyphox"',
      "Cache-Control": "no-store",
    },
  });
}

// Copied 2026-12-19 from the deployed Supabase function (version 47). It was never in the
// repository; the site's CD verification button calls it. Kept here so the standby has it.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

  try {
    const authHeader = req.headers.get("Authorization") ?? "";
    if (!authHeader.startsWith("Bearer ")) return json({ error: "not_authenticated" }, 401);

    const adminClient = createClient(supabaseUrl, supabaseServiceKey);
    const { data: { user }, error: authErr } = await adminClient.auth.getUser(authHeader.slice(7));
    if (authErr || !user) return json({ error: "not_authenticated" }, 401);

    const { data: profile } = await adminClient
      .from("profiles")
      .select("user_type, verification_status")
      .eq("id", user.id)
      .single();

    if (!profile) return json({ error: "profile_not_found" }, 403);
    if (!(["cd", "admin", "super_admin"].includes(profile.user_type))) {
      return json({ error: "not_eligible", user_type: profile.user_type }, 403);
    }
    if (profile.verification_status === "verified") return json({ error: "already_verified" }, 400);

    // Read secrets from DB
    const { data: rows } = await adminClient
      .from("app_secrets")
      .select("key, value")
      .in("key", ["didit_api_key", "didit_workflow_id", "app_url"]);

    const s = Object.fromEntries((rows ?? []).map((r: { key: string; value: string }) => [r.key, r.value]));
    const diditApiKey  = s["didit_api_key"] ?? "";
    const workflowId  = s["didit_workflow_id"] ?? "";
    const appUrl      = s["app_url"] ?? "https://slatecue.com";
    const callbackUrl = `${appUrl}?verification_return=1`;
    const now         = new Date().toISOString();

    if (!diditApiKey) return json({ error: "no_api_key_in_db", provider: "didit" });
    if (!workflowId)  return json({ error: "no_workflow_id_in_db", provider: "didit" });

    // Create a Didit v3 verification session
    // Correct endpoint: https://verification.didit.me/v3/session/
    // Correct auth:     x-api-key header (NOT Authorization: Bearer)
    const res = await fetch("https://verification.didit.me/v3/session/", {
      method: "POST",
      headers: {
        "x-api-key": diditApiKey,
        "Content-Type": "application/json",
        "accept": "application/json",
      },
      body: JSON.stringify({
        workflow_id: workflowId,
        vendor_data: user.id,
        callback: callbackUrl,
      }),
    });

    const responseText = await res.text();
    let responseJson: unknown;
    try { responseJson = JSON.parse(responseText); } catch { responseJson = responseText; }

    if (res.ok) {
      const sd = responseJson as { session_id?: string; id?: string; url?: string; verification_url?: string; session_token?: string };
      const sessionId = sd.session_id ?? sd.id ?? "";
      // Didit v3 returns a session_token; the verification URL is built from it
      const url = sd.url ?? sd.verification_url ??
        (sd.session_token ? `https://verification.didit.me/session/${sd.session_token}` : "");

      await adminClient.from("profiles").update({
        verification_provider:     "didit",
        verification_session_id:   sessionId,
        verification_status:       "pending",
        verification_submitted_at: now,
        updated_at: now,
      }).eq("id", user.id);

      return json({ url, provider: "didit", session_id: sessionId });
    }

    // Return the full Didit error so the UI debug panel can display it
    return json({
      error: "didit_api_error",
      provider: "didit",
      didit_status: res.status,
      didit_response: responseJson,
    });

  } catch (err) {
    return json({ error: String(err), provider: "didit" }, 500);
  }
});

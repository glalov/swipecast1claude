// Stand-in for deno.land/std@0.208.0/http/server.ts: the functions only use serve().
export function serve(handler: (req: Request) => Response | Promise<Response>, _opts?: unknown) {
  return Deno.serve(handler);
}

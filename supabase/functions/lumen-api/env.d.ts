declare module "jsr:@supabase/supabase-js@2" {
  export function createClient(supabaseUrl: string, supabaseKey: string, options?: Record<string, unknown>): any;
}

declare const Deno: {
  env: {
    get(key: string): string | undefined;
  };
  serve(handler: (req: Request) => Response | Promise<Response>): void;
};

import type {} from "@tanstack/react-start";

import * as z from "zod/mini";

export const authProvidersSchema = z.object({
  google: z.boolean(),
  github: z.boolean(),
  emailAndPassword: z.boolean(),
  oidc: z.nullable(z.object({ providerId: z.string(), name: z.string() })),
});
export type AuthProviders = z.infer<typeof authProvidersSchema>;

export interface AuthRequestContext {
  providers: AuthProviders;
  languages: string[];
}

declare module "@tanstack/react-start" {
  interface Register {
    server: { requestContext: AuthRequestContext };
  }
}

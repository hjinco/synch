import type { Meta, StoryObj } from "@storybook/react-vite";
import { http, HttpResponse, delay } from "msw";
import { userEvent, within } from "storybook/test";
import type { AuthProviders } from "../../src/server/modules/auth/pages/data";
import { AuthPage } from "../src/pages/auth";
import { english, json } from "./mocks";

const providers: AuthProviders = { google: true, github: true, emailAndPassword: true, oidc: null };
const oidc = { providerId: "oidc", name: "Pocket ID" };

const meta = {
  args: { providers },
  title: "Pages/Sign up",
  loaders: [english("signup")],
  render: (args, { loaded }) => (
    <AuthPage providers={args.providers} mode="signup" locale="en" t={loaded.t} />
  ),
  parameters: { size: "default", msw: { handlers: [json("/v1/auth/get-session", null)] } },
} satisfies Meta<{ providers: AuthProviders }>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};
export const EmailOnly: Story = {
  args: { providers: { ...providers, google: false, github: false } },
};
export const WithOidc: Story = {
  args: { providers: { ...providers, oidc } },
};
export const OidcOnly: Story = {
  args: { providers: { google: false, github: false, emailAndPassword: false, oidc } },
};
export const SocialError: Story = {
  parameters: { query: { error: "access_denied" } },
};
const submit: NonNullable<Story["play"]> = async ({ canvasElement }) => {
  const canvas = within(canvasElement);
  await userEvent.type(canvas.getByLabelText("Name"), "Alex Morgan");
  await userEvent.type(canvas.getByLabelText("Email"), "alex@example.com");
  await userEvent.type(canvas.getByLabelText("Password"), "example-password");
  await userEvent.click(canvas.getByRole("button", { name: "Create Account" }));
};
export const Submitting: Story = {
  parameters: {
    msw: {
      handlers: [
        json("/v1/auth/get-session", null),
        http.post("*/v1/auth/sign-up/email", async () => {
          await delay("infinite");
        }),
      ],
    },
  },
  play: submit,
};
export const Error: Story = {
  parameters: {
    msw: {
      handlers: [
        json("/v1/auth/get-session", null),
        http.post("*/v1/auth/sign-up/email", () =>
          HttpResponse.json(
            { message: "An account with this email already exists." },
            { status: 400 },
          ),
        ),
      ],
    },
  },
  play: submit,
};
export const VerificationRequired: Story = {
  parameters: {
    msw: {
      handlers: [
        json("/v1/auth/get-session", null),
        http.post("*/v1/auth/sign-up/email", () =>
          HttpResponse.json({ token: null }),
        ),
      ],
    },
  },
  play: submit,
};

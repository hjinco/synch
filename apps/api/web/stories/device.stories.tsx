import type { Meta, StoryObj } from "@storybook/react-vite";
import { http, HttpResponse } from "msw";
import { DevicePage } from "../src/pages/device";
import { english, json, loading, failure } from "./mocks";

const meta = {
  title: "Pages/Device",
  loaders: [english("device")],
  render: (_, { loaded }) => <DevicePage t={loaded.t} locale="en" />,
  parameters: {
    query: {
      user_code: "ABCD-EFGH",
      return_uri: "obsidian://synch-device-login",
    },
    msw: {
      handlers: [
        json("/v1/auth/device", { status: "pending" }),
        http.post("*/v1/auth/device/:decision", () =>
          HttpResponse.json({ ok: true }),
        ),
      ],
    },
  },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;
export const Pending: Story = {};
export const CliPending: Story = {
  parameters: {
    query: { user_code: "K7M2-P9Q4" },
    msw: {
      handlers: [
        json("/v1/auth/device", { status: "pending", client_id: "synch-cli" }),
      ],
    },
  },
};
export const CliApproved: Story = {
  parameters: {
    query: { user_code: "K7M2-P9Q4" },
    msw: {
      handlers: [
        json("/v1/auth/device", { status: "approved", client_id: "synch-cli" }),
      ],
    },
  },
};
export const Loading: Story = {
  parameters: { msw: { handlers: [loading("/v1/auth/get-session")] } },
};
export const MissingCode: Story = { parameters: { query: { user_code: "" } } };
export const Approved: Story = {
  parameters: {
    msw: { handlers: [json("/v1/auth/device", { status: "approved" })] },
  },
};
export const Denied: Story = {
  parameters: {
    msw: { handlers: [json("/v1/auth/device", { status: "denied" })] },
  },
};
export const Error: Story = {
  parameters: { msw: { handlers: [failure("/v1/auth/device")] } },
};

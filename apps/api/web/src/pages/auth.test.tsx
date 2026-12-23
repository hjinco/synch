import { requestUrl } from "./fetch-test-helpers";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { translator } from "../lib/i18n";
import { AuthPage } from "./auth";

const emailOnly = { google: false, github: false, emailAndPassword: true, oidc: null };
const bothProviders = { ...emailOnly, google: true, github: true };
const json = (value: unknown, status = 200) => Promise.resolve(Response.json(value, { status }));

afterEach(() => {
  document.cookie = "better-auth.last_used_login_method=; Max-Age=0; Path=/";
});

describe.each([
  { provider: "google", name: "Google" },
  { provider: "github", name: "GitHub" },
])("$name sign-in", ({ provider, name }) => {
  it("hides an unconfigured provider without a discovery request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await act(async () => {
      render(
        <AuthPage
          providers={emailOnly}
          mode="signup"
          t={await translator("signup", "en")}
          locale="en"
        />,
      );
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: `Continue with ${name}` })).toBeNull();
    expect(
      (screen.getByRole("button", { name: "Create Account" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it.each(["signin", "signup"] as const)(
    "starts the provider from %s without email fields and recovers after failure",
    async (mode) => {
      history.replaceState(
        null,
        "",
        `/${mode}?return_to=${encodeURIComponent("/device?user_code=ABCD&return_uri=obsidian%3A%2F%2Fsynch-device-login")}`,
      );
      const fetchMock = vi.fn((input: RequestInfo | URL) => {
        if (requestUrl(input).endsWith("get-session")) return json(null);
        return json({ message: "Failed" }, 503);
      });
      vi.stubGlobal("fetch", fetchMock);
      render(
        <AuthPage
          providers={{ ...emailOnly, [provider]: true }}
          mode={mode}
          t={await translator(mode, "en")}
          locale="ko"
        />,
      );
      await userEvent.click(await screen.findByRole("button", { name: `Continue with ${name}` }));
      await screen.findByText("Social sign-in failed or was canceled. Please try again.");
      await waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith(
          "/v1/auth/sign-in/social",
          expect.objectContaining({
            method: "POST",
            body: JSON.stringify({
              provider,
              callbackURL:
                "http://localhost:3000/device?user_code=ABCD&return_uri=obsidian%3A%2F%2Fsynch-device-login",
              errorCallbackURL: `http://localhost:3000/${mode}?lang=ko&return_to=http%3A%2F%2Flocalhost%3A3000%2Fdevice%3Fuser_code%3DABCD%26return_uri%3Dobsidian%253A%252F%252Fsynch-device-login`,
              disableRedirect: true,
            }),
          }),
        ),
      );
      expect(
        (screen.getByRole("button", { name: `Continue with ${name}` }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
    },
  );

  it("shows a safe error message after an OAuth callback failure", async () => {
    history.replaceState(null, "", "/signup?error=access_denied&error_description=untrusted-text");

    render(
      <AuthPage
        providers={{ ...emailOnly, [provider]: true }}
        mode="signup"
        t={await translator("signup", "en")}
        locale="en"
      />,
    );
    expect(
      screen.getByText("Social sign-in failed or was canceled. Please try again."),
    ).toBeTruthy();
    expect(screen.queryByText("untrusted-text")).toBeNull();
    await screen.findByRole("button", { name: `Continue with ${name}` });
  });
});

it("offers both configured providers and blocks duplicate submissions while signing in", async () => {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const fetchMock = vi.fn((_input: RequestInfo | URL) => pending);
  vi.stubGlobal("fetch", fetchMock);
  render(
    <AuthPage
      providers={bothProviders}
      mode="signup"
      t={await translator("signup", "en")}
      locale="en"
    />,
  );
  const github = await screen.findByRole("button", { name: "Continue with GitHub" });
  const google = screen.getByRole("button", { name: "Continue with Google" });
  await userEvent.click(github);
  expect((github as HTMLButtonElement).disabled).toBe(true);
  expect((google as HTMLButtonElement).disabled).toBe(true);
  await userEvent.click(google);
  expect(
    fetchMock.mock.calls.filter(([url]) => requestUrl(url).endsWith("sign-in/social")),
  ).toHaveLength(1);
  await act(async () => finish(Response.json({}, { status: 503 })));
  expect((github as HTMLButtonElement).disabled).toBe(false);
  expect((google as HTMLButtonElement).disabled).toBe(false);
});

it("shows a duplicate signup error without claiming a verification email was sent", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      json(
        { code: "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL", message: "Server duplicate error" },
        422,
      ),
    ),
  );
  render(
    <AuthPage
      providers={bothProviders}
      mode="signup"
      t={await translator("signup", "en")}
      locale="en"
    />,
  );
  await userEvent.type(screen.getByLabelText("Name"), "Existing User");
  await userEvent.type(screen.getByLabelText("Email"), "owner@example.com");
  await userEvent.type(screen.getByLabelText("Password"), "password-123");
  await userEvent.click(screen.getByRole("button", { name: "Create Account" }));
  await screen.findByText(
    "This email is already registered. Please sign in with your existing login method.",
  );
  expect(screen.queryByText("Check your email")).toBeNull();
  expect(screen.queryByRole("button", { name: "Email Sent" })).toBeNull();
  expect(
    (screen.getByRole("button", { name: "Create Account" }) as HTMLButtonElement).disabled,
  ).toBe(false);
});

describe("last used login method", () => {
  it.each([
    { method: "google", button: "Continue with Google" },
    { method: "github", button: "Continue with GitHub" },
  ])("marks only the last successful $method method", async ({ method, button }) => {
    document.cookie = `better-auth.last_used_login_method=${method}; Path=/`;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => json(null)),
    );
    render(
      <AuthPage
        providers={bothProviders}
        mode="signin"
        t={await translator("signin", "en")}
        locale="en"
      />,
    );
    const marked = await screen.findByRole("button", { name: `${button} Last used` });
    expect(within(marked).getByText("Last used")).toBeTruthy();
    expect(screen.getAllByText("Last used")).toHaveLength(1);
  });

  it.each(["email", "", "unknown", "google"])(
    "shows no badge when the last method is not an enabled OAuth provider (%s)",
    async (method) => {
      document.cookie = `better-auth.last_used_login_method=${method}; Path=/`;
      vi.stubGlobal(
        "fetch",
        vi.fn(() => json(null)),
      );
      render(
        <AuthPage
          providers={{ ...emailOnly, github: true }}
          mode="signin"
          t={await translator("signin", "en")}
          locale="en"
        />,
      );
      await screen.findByRole("button", { name: "Continue with GitHub" });
      expect(screen.queryByText("Last used")).toBeNull();
    },
  );

  it("keeps the previous method when a different provider fails", async () => {
    document.cookie = "better-auth.last_used_login_method=google; Path=/";
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        if (requestUrl(input).endsWith("get-session")) return json(null);
        return json({}, 503);
      }),
    );
    render(
      <AuthPage
        providers={bothProviders}
        mode="signin"
        t={await translator("signin", "en")}
        locale="en"
      />,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Continue with GitHub" }));
    await screen.findByText("Social sign-in failed or was canceled. Please try again.");
    expect(screen.getByRole("button", { name: "Continue with Google Last used" })).toBeTruthy();
    expect(document.cookie).toContain("better-auth.last_used_login_method=google");
  });
});

describe("OIDC sign-in", () => {
  const oidcProviders = (overrides: Partial<typeof emailOnly> = {}) => ({
    google: false,
    github: false,
    emailAndPassword: true,
    oidc: { providerId: "oidc", name: "Pocket ID" },
    ...overrides,
  });

  it.each(["signin", "signup"] as const)(
    "starts the configured provider from %s through social sign-in",
    async (mode) => {
      history.replaceState(
        null,
        "",
        `/${mode}?return_to=${encodeURIComponent("/device?user_code=ABCD")}`,
      );
      const fetchMock = vi.fn((input: RequestInfo | URL) => {
        if (requestUrl(input).endsWith("get-session")) return json(null);
        return json({ message: "Failed" }, 503);
      });
      vi.stubGlobal("fetch", fetchMock);
      const t = await translator(mode, "en");
      render(<AuthPage providers={oidcProviders()} mode={mode} t={t} locale="en" />);
      await userEvent.click(
        await screen.findByRole("button", {
          name: t("continueWithProvider", { name: "Pocket ID" }),
        }),
      );
      await waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith(
          "/v1/auth/sign-in/social",
          expect.objectContaining({
            method: "POST",
            body: JSON.stringify({
              provider: "oidc",
              callbackURL: "http://localhost:3000/device?user_code=ABCD",
              errorCallbackURL: `http://localhost:3000/${mode}?lang=en&return_to=http%3A%2F%2Flocalhost%3A3000%2Fdevice%3Fuser_code%3DABCD`,
              disableRedirect: true,
            }),
          }),
        ),
      );
    },
  );

  it("hides OIDC when no issuer is configured", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => json(null)),
    );
    const t = await translator("signin", "en");
    await act(async () => {
      render(<AuthPage providers={emailOnly} mode="signin" t={t} locale="en" />);
    });
    expect(
      screen.queryByRole("button", { name: t("continueWithProvider", { name: "Pocket ID" }) }),
    ).toBeNull();
    expect(screen.getByLabelText(t("password"))).toBeTruthy();
  });

  it.each(["signin", "signup"] as const)(
    "hides the password form on %s when password authentication is disabled",
    async (mode) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() => json(null)),
      );
      const t = await translator(mode, "en");
      render(
        <AuthPage
          providers={oidcProviders({ emailAndPassword: false })}
          mode={mode}
          t={t}
          locale="en"
        />,
      );
      await screen.findByRole("button", { name: t("continueWithProvider", { name: "Pocket ID" }) });
      expect(screen.queryByLabelText(t("email"))).toBeNull();
      expect(screen.queryByLabelText(t("password"))).toBeNull();
      expect(screen.queryByRole("button", { name: t("submit") })).toBeNull();
    },
  );

  it("marks the provider as the last used login method", async () => {
    document.cookie = "better-auth.last_used_login_method=oidc; Path=/";
    vi.stubGlobal(
      "fetch",
      vi.fn(() => json(null)),
    );
    const t = await translator("signin", "en");
    render(<AuthPage providers={oidcProviders()} mode="signin" t={t} locale="en" />);
    const button = await screen.findByRole("button", {
      name: `${t("continueWithProvider", { name: "Pocket ID" })} ${t("lastUsed")}`,
    });
    expect(within(button).getByText(t("lastUsed"))).toBeTruthy();
  });

  it.each(["de", "ja", "ko", "zh-cn", "zh-tw"] as const)(
    "translates the provider label for %s",
    async (locale) => {
      const [english, translated] = await Promise.all([
        translator("signin", "en"),
        translator("signin", locale),
      ]);
      const label = translated("continueWithProvider", { name: "Pocket ID" });
      expect(label).toContain("Pocket ID");
      expect(label).not.toBe(english("continueWithProvider", { name: "Pocket ID" }));
    },
  );
});

describe("OAuth callback errors", () => {
  it.each([
    { error: "email_not_verified", key: "socialEmailNotVerified" },
    { error: "account_not_linked", key: "socialAccountNotLinked" },
    { error: "access_denied", key: "socialFailed" },
  ] as const)("explains the $error callback error", async ({ error, key }) => {
    history.replaceState(null, "", `/signin?error=${error}&error_description=untrusted-text`);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => json(null)),
    );
    const t = await translator("signin", "en");
    await act(async () => {
      render(<AuthPage providers={emailOnly} mode="signin" t={t} locale="en" />);
    });
    expect(screen.getByText(t(key))).toBeTruthy();
    expect(screen.queryByText("untrusted-text")).toBeNull();
  });

  it.each(["de", "ja", "ko", "zh-cn", "zh-tw"] as const)(
    "translates the specific callback errors for %s",
    async (locale) => {
      const [english, translated] = await Promise.all([
        translator("signup", "en"),
        translator("signup", locale),
      ]);
      for (const key of ["socialEmailNotVerified", "socialAccountNotLinked"] as const) {
        expect(translated(key)).not.toBe(english(key));
      }
    },
  );
});

describe("no sign-in methods", () => {
  it.each(["signin", "signup"] as const)(
    "explains on %s when password authentication is disabled and no provider is configured",
    async (mode) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() => json(null)),
      );
      const t = await translator(mode, "en");
      render(
        <AuthPage
          providers={{ ...emailOnly, emailAndPassword: false }}
          mode={mode}
          t={t}
          locale="en"
        />,
      );
      const message = await screen.findByText(t("noSignInMethods"));
      const alert = message.closest('[role="alert"]');
      expect(alert).toBeTruthy();
      expect(alert?.getAttribute("aria-live")).toBe("assertive");
      expect(message.closest("#no-sign-in-methods")?.getAttribute("role")).toBe("none");
    },
  );
});

describe("verification live region", () => {
  it("injects the verification banner into a pre-mounted polite live region while disabling submit", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => json({ token: null })),
    );
    const t = await translator("signup", "en");
    const { container } = render(
      <AuthPage providers={emailOnly} mode="signup" t={t} locale="en" />,
    );

    const form = container.querySelector("form")!;
    const politeRegionsBefore = Array.from(
      form.querySelectorAll<HTMLElement>('[role="status"][aria-live="polite"][aria-atomic="true"]'),
    );
    expect(politeRegionsBefore.length).toBeGreaterThanOrEqual(2);
    expect(form.querySelector("#success-container")).toBeNull();

    await userEvent.type(screen.getByLabelText("Name"), "New User");
    await userEvent.type(screen.getByLabelText("Email"), "new@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "password-123");
    await userEvent.click(screen.getByRole("button", { name: "Create Account" }));

    await screen.findByText("Check your email");
    const banner = form.querySelector<HTMLElement>("#success-container");
    expect(banner).toBeTruthy();
    expect(banner?.getAttribute("role")).toBe("none");
    const wrapper = banner?.closest<HTMLElement>('[role="status"]');
    expect(wrapper).toBeTruthy();
    expect(wrapper?.getAttribute("aria-live")).toBe("polite");
    expect(wrapper?.getAttribute("aria-atomic")).toBe("true");
    expect(politeRegionsBefore).toContain(wrapper);
    expect((screen.getByRole("button", { name: "Email Sent" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});

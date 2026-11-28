import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";

import privateProductionAccess from "../../netlify/edge-functions/private-production-access.js";

const PASSWORD = "482731";

function createContext(cookieValue) {
  return {
    cookies: {
      get: vi.fn(() => cookieValue),
      set: vi.fn(),
    },
    next: vi.fn(async () => new Response("public site")),
  };
}

describe("private production access edge function", () => {
  beforeEach(() => {
    vi.stubGlobal("crypto", webcrypto);
    vi.stubGlobal("Netlify", {
      env: {
        get: vi.fn(() => PASSWORD),
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not lock the development domain", async () => {
    const context = createContext();
    const response = await privateProductionAccess(
      new Request("https://crew.djpapzin.com/"),
      context,
    );

    expect(response).toBeUndefined();
    expect(context.cookies.get).not.toHaveBeenCalled();
  });

  it("fails closed on production when the password is not configured", async () => {
    Netlify.env.get.mockReturnValue(undefined);
    const context = createContext();
    const response = await privateProductionAccess(
      new Request("https://mixes.djpapzin.com/"),
      context,
    );

    expect(response.status).toBe(503);
    expect(await response.text()).toContain("Private access is being configured");
    expect(context.next).not.toHaveBeenCalled();
  });

  it("shows the private access form instead of production content", async () => {
    const context = createContext();
    const response = await privateProductionAccess(
      new Request("https://mixes.djpapzin.com/mixes?search=crew"),
      context,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const html = await response.text();
    expect(html).toContain("Private for now.");
    expect(html).toContain("6-digit passcode");
    expect(html).toContain('inputmode="numeric"');
    expect(html).toContain('pattern="[0-9]{6}"');
    expect(context.next).not.toHaveBeenCalled();
  });

  it("fails closed if the configured secret is not exactly six digits", async () => {
    Netlify.env.get.mockReturnValue("not-six-digits");
    const context = createContext();
    const response = await privateProductionAccess(
      new Request("https://mixes.djpapzin.com/"),
      context,
    );

    expect(response.status).toBe(503);
    expect(context.next).not.toHaveBeenCalled();
  });

  it("rejects an incorrect password without setting a cookie", async () => {
    const context = createContext();
    const body = new URLSearchParams({ password: "000000" });
    const response = await privateProductionAccess(
      new Request("https://mixes.djpapzin.com/__private-access?return=%2Fmixes", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: "https://mixes.djpapzin.com",
        },
        body,
      }),
      context,
    );

    expect(response.status).toBe(401);
    expect(context.cookies.set).not.toHaveBeenCalled();
  });

  it("sets a secure owner cookie after a correct password", async () => {
    const context = createContext();
    const body = new URLSearchParams({ password: PASSWORD });
    const response = await privateProductionAccess(
      new Request("https://mixes.djpapzin.com/__private-access?return=%2Fmixes", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: "https://mixes.djpapzin.com",
        },
        body,
      }),
      context,
    );

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://mixes.djpapzin.com/mixes");
    expect(context.cookies.set).toHaveBeenCalledWith(expect.objectContaining({
      name: "papzin_private_access",
      httpOnly: true,
      secure: true,
      sameSite: "Strict",
    }));
  });

  it("accepts a same-site browser form submission when Origin is omitted", async () => {
    const context = createContext();
    const body = new URLSearchParams({ password: PASSWORD });
    const response = await privateProductionAccess(
      new Request("https://mixes.djpapzin.com/__private-access?return=%2Fmixes", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
        },
        body,
      }),
      context,
    );

    expect(response.status).toBe(303);
    expect(context.cookies.set).toHaveBeenCalledOnce();
  });

  it("accepts an opaque-origin browser form when the passcode is correct", async () => {
    const context = createContext();
    const body = new URLSearchParams({ password: PASSWORD });
    const response = await privateProductionAccess(
      new Request("https://mixes.djpapzin.com/__private-access?return=%2Fmixes", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: "null",
        },
        body,
      }),
      context,
    );

    expect(response.status).toBe(303);
    expect(context.cookies.set).toHaveBeenCalledOnce();
  });

  it("rejects a form submission carrying a foreign Origin", async () => {
    const context = createContext();
    const body = new URLSearchParams({ password: PASSWORD });
    const response = await privateProductionAccess(
      new Request("https://mixes.djpapzin.com/__private-access?return=%2Fmixes", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: "https://attacker.example",
        },
        body,
      }),
      context,
    );

    expect(response.status).toBe(403);
    expect(context.cookies.set).not.toHaveBeenCalled();
  });

  it("allows a request carrying the valid owner cookie", async () => {
    const loginContext = createContext();
    const loginBody = new URLSearchParams({ password: PASSWORD });
    await privateProductionAccess(
      new Request("https://mixes.djpapzin.com/__private-access", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: "https://mixes.djpapzin.com",
        },
        body: loginBody,
      }),
      loginContext,
    );
    const cookie = loginContext.cookies.set.mock.calls[0][0].value;

    const context = createContext(cookie);
    const response = await privateProductionAccess(
      new Request("https://mixes.djpapzin.com/"),
      context,
    );

    expect(await response.text()).toBe("public site");
    expect(context.next).toHaveBeenCalledOnce();
  });
});


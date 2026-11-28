import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";

import privateProductionAccess from "../../netlify/edge-functions/private-production-access.js";

const PASSWORD = "owner-only-test-password";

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
    expect(await response.text()).toContain("Private for now.");
    expect(context.next).not.toHaveBeenCalled();
  });

  it("rejects an incorrect password without setting a cookie", async () => {
    const context = createContext();
    const body = new URLSearchParams({ password: "not-the-password" });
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


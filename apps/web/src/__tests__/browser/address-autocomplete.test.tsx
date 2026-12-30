import { setTimeout as delay } from "node:timers/promises";

// @vitest-environment jsdom
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import React, { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const searchAddresses = vi.fn();
const checkAddressMatch = vi.fn();

vi.mock("@/functions/address", () => ({
  checkAddressMatch: (...args: unknown[]) => checkAddressMatch(...args),
  searchAddresses: (...args: unknown[]) => searchAddresses(...args),
}));

// The component keeps a per-session provider cutoff and caches at module
// level, so each test loads a fresh copy.
async function loadComponent() {
  vi.resetModules();
  return await import("@/components/address-autocomplete");
}

const SUGGESTION = {
  city: "Springfield",
  label: "742 Evergreen Terrace, Springfield, IL 62701",
  state: "IL",
  street: "742 Evergreen Terrace",
  zip: "62701",
};

describe("AddressAutocomplete", () => {
  beforeEach(() => {
    searchAddresses.mockReset();
    checkAddressMatch.mockReset();
  });

  it("keeps the typed unit when a suggestion is picked", async () => {
    searchAddresses.mockResolvedValue({
      configured: true,
      suggestions: [SUGGESTION],
    });
    const { default: AddressAutocomplete } = await loadComponent();
    const calls: string[] = [];
    let selected: unknown;

    function Harness() {
      const [value, setValue] = useState("");
      return (
        <AddressAutocomplete
          onChange={(next) => {
            calls.push(`change:${next}`);
            setValue(next);
          }}
          onSelect={(address) => {
            calls.push("select");
            selected = address;
          }}
          value={value}
        />
      );
    }

    render(<Harness />);
    await userEvent.type(screen.getByRole("textbox"), "742 Evergreen Apt 2B");
    const option = await screen.findByRole(
      "button",
      { name: SUGGESTION.label },
      { timeout: 3000 }
    );
    expect(screen.getByRole("link", { name: "Geoapify" })).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "OpenStreetMap" })
    ).toBeInTheDocument();
    // The server strips the unit before calling Geoapify (see geoapify.test).
    expect(searchAddresses).toHaveBeenCalledWith({
      data: { query: "742 Evergreen Apt 2B" },
    });

    await userEvent.click(option);
    expect(selected).toEqual({
      city: "Springfield",
      state: "IL",
      street: "742 Evergreen Terrace Apt 2B",
      zip: "62701",
    });
    // Street goes in before the rest so a page rebuilding its form from
    // stale state cannot wipe the picked city and ZIP.
    expect(calls.slice(-2)).toEqual([
      "change:742 Evergreen Terrace Apt 2B",
      "select",
    ]);
    expect(screen.getByRole("textbox")).toHaveValue(
      "742 Evergreen Terrace Apt 2B"
    );
  });

  it("falls back to manual entry when the provider is not configured", async () => {
    searchAddresses.mockResolvedValue({ configured: false, suggestions: [] });
    const { default: AddressAutocomplete } = await loadComponent();

    function Harness() {
      const [value, setValue] = useState("");
      return (
        <AddressAutocomplete
          onChange={setValue}
          onSelect={() => {}}
          value={value}
        />
      );
    }

    render(<Harness />);
    const input = screen.getByRole("textbox");
    await userEvent.type(input, "12 Main St Unit 5");
    expect(
      await screen.findByText(
        /Address suggestions aren't available/,
        undefined,
        {
          timeout: 3000,
        }
      )
    ).toBeInTheDocument();
    expect(input).toHaveValue("12 Main St Unit 5");
    expect(input).toBeEnabled();

    // After the cutoff, further typing makes no more provider calls.
    await userEvent.type(input, " Rear");
    await act(() => delay(700));
    expect(searchAddresses).toHaveBeenCalledTimes(1);
  });

  it("stays usable when the server call itself throws", async () => {
    searchAddresses.mockRejectedValue(new Error("network down"));
    const { default: AddressAutocomplete } = await loadComponent();

    function Harness() {
      const [value, setValue] = useState("");
      return (
        <AddressAutocomplete
          onChange={setValue}
          onSelect={() => {}}
          value={value}
        />
      );
    }

    render(<Harness />);
    const input = screen.getByRole("textbox");
    await userEvent.type(input, "500 Oak Ave");
    await waitFor(() => expect(searchAddresses).toHaveBeenCalled(), {
      timeout: 3000,
    });
    await waitFor(() =>
      expect(screen.queryByText("Searching addresses…")).toBeNull()
    );
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
    expect(input).toHaveValue("500 Oak Ave");
  });
});

describe("AddressMatchHint", () => {
  const ADDRESS = {
    city: "Springfield",
    state: "IL",
    street: "742 Evergreen Terrace Apt 2B",
    zip: "62701",
  };

  beforeEach(() => {
    checkAddressMatch.mockReset();
  });

  it("shows advisory feedback with attribution for a complete address", async () => {
    checkAddressMatch.mockResolvedValue({
      message: "Found on the map. Unit numbers aren't checked.",
      status: "matched",
    });
    const { AddressMatchHint } = await loadComponent();
    render(<AddressMatchHint address={ADDRESS} />);
    const hint = await screen.findByTestId("address-match-hint", undefined, {
      timeout: 3000,
    });
    expect(hint).toHaveTextContent("Unit numbers aren't checked");
    expect(screen.getByRole("link", { name: "Geoapify" })).toBeInTheDocument();
    expect(checkAddressMatch).toHaveBeenCalledTimes(1);
  });

  it("does not call the provider until the address is complete", async () => {
    const { AddressMatchHint } = await loadComponent();
    render(<AddressMatchHint address={{ ...ADDRESS, zip: "" }} />);
    await act(() => delay(1200));
    expect(checkAddressMatch).not.toHaveBeenCalled();
    expect(screen.queryByTestId("address-match-hint")).toBeNull();
  });

  it.each([
    ["unavailable", { message: null, status: "unavailable" }],
    ["unconfigured", { message: null, status: "unconfigured" }],
  ])("renders nothing when the provider is %s", async (_label, result) => {
    checkAddressMatch.mockResolvedValue(result);
    const { AddressMatchHint } = await loadComponent();
    render(<AddressMatchHint address={ADDRESS} />);
    await waitFor(() => expect(checkAddressMatch).toHaveBeenCalled(), {
      timeout: 3000,
    });
    await act(() => delay(50));
    expect(screen.queryByTestId("address-match-hint")).toBeNull();
  });

  it("renders nothing when the check throws", async () => {
    checkAddressMatch.mockRejectedValue(new Error("boom"));
    const { AddressMatchHint } = await loadComponent();
    render(<AddressMatchHint address={ADDRESS} />);
    await waitFor(() => expect(checkAddressMatch).toHaveBeenCalled(), {
      timeout: 3000,
    });
    expect(screen.queryByTestId("address-match-hint")).toBeNull();
  });
});

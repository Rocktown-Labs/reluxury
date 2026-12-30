import { Input } from "@reluxury/ui/components/input";
import { Label } from "@reluxury/ui/components/label";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { MapPin } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import RequiredMark from "@/components/required-mark";
import { checkAddressMatch, searchAddresses } from "@/functions/address";
import type { AddressMatch } from "@/functions/address";
import { isCompleteAddress, mergeUnit } from "@/lib/geoapify";
import type { AddressFields, AddressSuggestion } from "@/lib/geoapify";

export type SelectedAddress = AddressFields;

/**
 * Shared for the page session. Once Geoapify is down, unconfigured, or out
 * of daily quota we stop calling it and leave manual entry in place.
 */
const providerState = { down: false };
const suggestionCache = new Map<string, AddressSuggestion[]>();
const matchCache = new Map<string, AddressMatch>();

const MIN_QUERY_LENGTH = 4;

export function GeoapifyAttribution({
  className = "",
}: {
  className?: string;
}) {
  return (
    <p className={`text-[11px] text-muted-foreground ${className}`}>
      Powered by{" "}
      <a
        className="underline hover:text-foreground"
        href="https://www.geoapify.com/"
        rel="noopener noreferrer"
        target="_blank"
      >
        Geoapify
      </a>{" "}
      · ©{" "}
      <a
        className="underline hover:text-foreground"
        href="https://www.openstreetmap.org/copyright"
        rel="noopener noreferrer"
        target="_blank"
      >
        OpenStreetMap
      </a>{" "}
      contributors
    </p>
  );
}

export default function AddressAutocomplete({
  id = "address-search",
  onSelect,
  placeholder = "Start typing your street address...",
  value,
  onChange,
}: {
  id?: string;
  onChange: (value: string) => void;
  onSelect: (address: SelectedAddress) => void;
  placeholder?: string;
  value: string;
}) {
  const [suggestions, setSuggestions] = useState<AddressSuggestion[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  // The street we just filled in from a pick; searching it again wastes a call.
  const pickedRef = useRef<string | null>(null);

  const [debouncedQuery] = useDebouncedValue(value, { wait: 450 });

  useEffect(() => {
    const query = debouncedQuery.trim();
    if (
      query.length < MIN_QUERY_LENGTH ||
      query === pickedRef.current ||
      providerState.down
    ) {
      setSuggestions([]);
      setIsOpen(false);
      return;
    }
    const cacheKey = query.toLowerCase();
    const cached = suggestionCache.get(cacheKey);
    if (cached) {
      setSuggestions(cached);
      setIsOpen(cached.length > 0);
      return;
    }
    let cancelled = false;
    const runSearch = async () => {
      setIsSearching(true);
      try {
        const result = await searchAddresses({ data: { query } });
        if (cancelled) {
          return;
        }
        if (!result.configured || result.unavailable) {
          providerState.down = true;
          setNotice(
            "Address suggestions aren't available right now. Enter your address in the fields below."
          );
        }
        suggestionCache.set(cacheKey, result.suggestions);
        setSuggestions(result.suggestions);
        setIsOpen(result.suggestions.length > 0);
      } catch {
        if (!cancelled) {
          setSuggestions([]);
          setIsOpen(false);
        }
      } finally {
        if (!cancelled) {
          setIsSearching(false);
        }
      }
    };
    void runSearch();
    return () => {
      cancelled = true;
    };
  }, [debouncedQuery]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (boxRef.current && !boxRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, []);

  return (
    <div ref={boxRef} className="relative space-y-2">
      <Label htmlFor={id}>
        Search Address <RequiredMark />
      </Label>
      <div className="relative">
        <MapPin className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gold" />
        <Input
          id={id}
          autoComplete="street-address"
          className="border-gold/10 bg-background pl-9"
          onChange={(e) => {
            pickedRef.current = null;
            onChange(e.target.value);
            setIsOpen(true);
          }}
          onFocus={() => {
            if (suggestions.length > 0) {
              setIsOpen(true);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setIsOpen(false);
            }
          }}
          placeholder={placeholder}
          value={value}
        />
      </div>
      {isSearching && (
        <p className="text-xs text-muted-foreground">Searching addresses…</p>
      )}
      {isOpen && suggestions.length > 0 && (
        <div className="absolute z-30 mt-1 w-full rounded-xl border border-gold/15 bg-card p-1 shadow-xl shadow-black/40">
          <ul className="max-h-60 overflow-y-auto">
            {suggestions.map((suggestion) => (
              <li key={suggestion.label}>
                <button
                  className="flex w-full items-start gap-2 rounded-lg px-3 py-2 text-left text-sm text-foreground hover:bg-gold/10"
                  onClick={() => {
                    // Map data has no unit numbers, so keep the one typed.
                    const street = mergeUnit(suggestion.street, value);
                    pickedRef.current = street;
                    // onChange first: pages that rebuild form state from a
                    // stale copy would otherwise wipe the picked city/ZIP.
                    onChange(street);
                    onSelect({
                      city: suggestion.city,
                      state: suggestion.state,
                      street,
                      zip: suggestion.zip,
                    });
                    setIsOpen(false);
                  }}
                  type="button"
                >
                  <MapPin className="mt-0.5 h-3.5 w-3.5 shrink-0 text-gold" />
                  <span>{suggestion.label}</span>
                </button>
              </li>
            ))}
          </ul>
          <GeoapifyAttribution className="border-t border-gold/10 px-3 py-1.5" />
        </div>
      )}
      {notice && value.trim().length >= MIN_QUERY_LENGTH && !isSearching && (
        <p className="text-xs text-muted-foreground">{notice}</p>
      )}
    </div>
  );
}

/**
 * Advisory feedback once the address looks complete. It only informs the
 * customer; it never blocks submit.
 */
export function AddressMatchHint({ address }: { address: AddressFields }) {
  const complete = isCompleteAddress(address);
  const key = complete
    ? [address.street, address.city, address.state, address.zip]
        .map((part) => part.trim().toLowerCase())
        .join("|")
    : "";
  const [debouncedKey] = useDebouncedValue(key, { wait: 900 });
  const [result, setResult] = useState<{ key: string; match: AddressMatch }>();

  useEffect(() => {
    if (!debouncedKey || providerState.down) {
      return;
    }
    const cached = matchCache.get(debouncedKey);
    if (cached) {
      setResult({ key: debouncedKey, match: cached });
      return;
    }
    const [street = "", city = "", state = "", zip = ""] =
      debouncedKey.split("|");
    let cancelled = false;
    const runCheck = async () => {
      try {
        const match = await checkAddressMatch({
          data: { city, state: state.toUpperCase(), street, zip },
        });
        if (match.status === "unavailable" || match.status === "unconfigured") {
          providerState.down = true;
        }
        matchCache.set(debouncedKey, match);
        if (!cancelled) {
          setResult({ key: debouncedKey, match });
        }
      } catch {
        // Advisory only: stay quiet if the check itself fails.
      }
    };
    void runCheck();
    return () => {
      cancelled = true;
    };
  }, [debouncedKey]);

  if (!key || result?.key !== key || !result.match.message) {
    return null;
  }
  const good = result.match.status === "matched";
  return (
    <div
      aria-live="polite"
      className={`rounded-lg border px-3 py-2 text-xs ${good ? "border-gold/20 bg-gold/5 text-foreground" : "border-amber-500/30 bg-amber-500/5 text-foreground"}`}
      data-testid="address-match-hint"
    >
      <p>{result.match.message}</p>
      <GeoapifyAttribution className="mt-1" />
    </div>
  );
}

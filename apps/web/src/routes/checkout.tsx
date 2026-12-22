/* oxlint-disable no-use-before-define, no-array-reduce, func-style, complexity */
import { Button } from "@reluxury/ui/components/button";
import { Input } from "@reluxury/ui/components/input";
import { Label } from "@reluxury/ui/components/label";
import {
  RadioGroup,
  RadioGroupItem,
} from "@reluxury/ui/components/radio-group";
import { Separator } from "@reluxury/ui/components/separator";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { ArrowLeft, MapPin, Truck, CreditCard } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { z } from "zod";

import AddressAutocomplete from "@/components/address-autocomplete";
import RequiredMark from "@/components/required-mark";
import { validateConsignmentAddress } from "@/functions/address";
import { getCart } from "@/functions/cart";
import { createOrder, getCheckoutShippingRates } from "@/functions/orders";
import { cancelCheckout, syncCheckoutSession } from "@/functions/payments";
import { getProductsByIds } from "@/functions/store";
import { authClient } from "@/lib/auth-client";
import {
  clearGuestCart,
  getGuestCart,
  removeFromGuestCart,
} from "@/lib/guest-cart";
import { formatPhoneNumber, optionalPhoneSchema } from "@/lib/phone";
import { footerContactQueryOptions } from "@/lib/queries";
import { queryClient } from "@/lib/query-client";
import type { ShippoRate } from "@/lib/shippo";

export const Route = createFileRoute("/checkout")({
  component: CheckoutComponent,
  loader: async () => {
    const cartItems = await getCart();
    return { cartItems };
  },
  validateSearch: (search) =>
    z
      .object({
        canceled: z.string().optional(),
        orderId: z.string().optional(),
        session_id: z.string().optional(),
        success: z.string().optional(),
      })
      .parse(search),
});

interface CheckoutItem {
  id: string;
  product: {
    categoryId: string | null;
    title: string;
    images: { url: string }[];
    salePrice: number | null;
    price: number;
  };
  quantity: number;
}

function CheckoutComponent() {
  const { cartItems: serverCartItems } = Route.useLoaderData();
  const search = Route.useSearch();
  const { data: session } = authClient.useSession();
  const { data: contact } = useQuery(footerContactQueryOptions());
  const pickupAddress = (
    contact?.address ?? "14217 Corvallis Rd, Ste F, Maumelle, AR 72113"
  ).replaceAll("\n", ", ");
  const router = useRouter();

  const [deliveryMethod, setDeliveryMethod] = useState<"pickup" | "shipping">(
    "pickup"
  );
  const [checkoutKey, setCheckoutKey] = useState(() => crypto.randomUUID());
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isRedirecting, setIsRedirecting] = useState(false);
  const [orderComplete, setOrderComplete] = useState(false);
  const [orderNumber, setOrderNumber] = useState("");
  const [returnStatus, setReturnStatus] = useState<{
    message: string;
    tone: "cancelled" | "pending";
  } | null>(null);
  const [isResolvingReturn, setIsResolvingReturn] = useState(
    Boolean(search.success && search.session_id) ||
      Boolean(search.canceled && search.orderId)
  );
  const handledReturnRef = useRef(false);
  const [shippingRates, setShippingRates] = useState<ShippoRate[]>([]);
  const [selectedRateId, setSelectedRateId] = useState("");
  const [isLoadingRates, setIsLoadingRates] = useState(false);
  const [formData, setFormData] = useState({
    address: "",
    city: "",
    email: "",
    name: "",
    phone: "",
    state: "",
    zip: "",
  });
  const [addressSearch, setAddressSearch] = useState("");

  const [guestItems, setGuestItems] = useState<CheckoutItem[]>([]);
  const [isLoadingGuest, setIsLoadingGuest] = useState(true);
  const [unavailableGuestCount, setUnavailableGuestCount] = useState(0);

  useEffect(() => {
    if (session) {
      setGuestItems([]);
      setUnavailableGuestCount(0);
      setIsLoadingGuest(false);
      return;
    }

    const raw = getGuestCart();
    if (raw.length === 0) {
      setGuestItems([]);
      setIsLoadingGuest(false);
      return;
    }

    const ids = raw.map((item) => item.productId);
    (async () => {
      try {
        const products = await getProductsByIds({ data: ids });
        const merged: CheckoutItem[] = [];
        const unavailable: typeof raw = [];
        for (const item of raw) {
          const product = products.find((p) => p.id === item.productId);
          if (!product) {
            unavailable.push(item);
            continue;
          }
          merged.push({
            id: `${item.productId}-${item.size ?? "no-size"}`,
            product: {
              categoryId: product.categoryId,
              images: product.images ?? [],
              price: product.price,
              salePrice: product.salePrice,
              title: product.title,
            },
            quantity: item.quantity,
          });
        }
        for (const item of unavailable) {
          removeFromGuestCart(item.productId, item.size ?? null);
        }
        setUnavailableGuestCount(unavailable.length);
        setGuestItems(merged);
      } catch {
        toast.error("Failed to load cart");
      } finally {
        setIsLoadingGuest(false);
      }
    })();
  }, [session]);

  useEffect(() => {
    if (handledReturnRef.current) {
      return;
    }
    const clearReturnParams = async () => {
      try {
        await router.navigate({ replace: true, search: {}, to: "/checkout" });
      } catch {
        // The URL cleanup is best-effort; the payment state is already resolved.
      }
    };
    const finishPaid = async (orderNum: string) => {
      setOrderNumber(orderNum);
      setOrderComplete(true);
      clearGuestCart();
      setGuestItems([]);
      await queryClient.invalidateQueries({ queryKey: ["cart"] });
      await queryClient.invalidateQueries({ queryKey: ["cart-count"] });
      await router.invalidate({ sync: true });
    };

    if (search.success && search.session_id) {
      handledReturnRef.current = true;
      const sessionId = search.session_id;
      const { orderId } = search;
      (async () => {
        try {
          const status = await syncCheckoutSession({
            data: { orderId, sessionId },
          });
          if (
            status &&
            (status.paymentStatus === "paid" ||
              status.paymentStatus === "partially_refunded" ||
              status.paymentStatus === "refunded")
          ) {
            await finishPaid(status.orderNumber);
            return;
          }
          setReturnStatus({
            message:
              "Payment is still processing with Stripe. Your reservation is held while we wait for confirmation — check your dashboard for updates.",
            tone: "pending",
          });
        } catch {
          setReturnStatus({
            message:
              "We could not verify your payment yet. If you completed payment, your order will update once Stripe confirms it.",
            tone: "pending",
          });
        } finally {
          await clearReturnParams();
          setIsResolvingReturn(false);
        }
      })();
      return;
    }

    if (search.canceled && search.orderId) {
      handledReturnRef.current = true;
      const { orderId } = search;
      (async () => {
        try {
          const status = await cancelCheckout({ data: { orderId } });
          if (
            status &&
            (status.paymentStatus === "paid" ||
              status.paymentStatus === "partially_refunded" ||
              status.paymentStatus === "refunded")
          ) {
            await finishPaid(status.orderNumber);
            return;
          }
          setCheckoutKey(crypto.randomUUID());
          setReturnStatus({
            message:
              "Checkout was canceled. Your item was returned to your cart and no payment was taken.",
            tone: "cancelled",
          });
          await queryClient.invalidateQueries({ queryKey: ["cart"] });
          await router.invalidate({ sync: true });
        } catch {
          setCheckoutKey(crypto.randomUUID());
          setReturnStatus({
            message:
              "Checkout was canceled and no payment was taken. Your cart is ready when you are.",
            tone: "cancelled",
          });
        } finally {
          await clearReturnParams();
          setIsResolvingReturn(false);
        }
      })();
      return;
    }
    setIsResolvingReturn(false);
  }, [
    router,
    search.canceled,
    search.orderId,
    search.session_id,
    search.success,
  ]);

  const cartItems = session ? serverCartItems : guestItems;
  const statusBanner = returnStatus ? (
    <div
      role="status"
      className={`mb-6 rounded-xl border p-4 text-left text-sm ${
        returnStatus.tone === "cancelled"
          ? "border-gold/30 bg-gold/5 text-foreground"
          : "border-amber-400/30 bg-amber-400/5 text-amber-300"
      }`}
    >
      {returnStatus.message}
    </div>
  ) : null;

  let subtotal = 0;
  for (const item of cartItems) {
    const price = item.product.salePrice ?? item.product.price;
    subtotal += price * item.quantity;
  }

  const shippingCost = deliveryMethod === "shipping" ? 9.99 : 0;
  const selectedShippingRate = shippingRates.find(
    (rate) => rate.objectId === selectedRateId
  );
  const resolvedShippingCost =
    deliveryMethod === "shipping"
      ? Number(selectedShippingRate?.amount ?? shippingCost)
      : 0;
  const total = subtotal + resolvedShippingCost;

  const getShippingAddressPayload = () => ({
    address: formData.address,
    city: formData.city,
    email: formData.email,
    name: formData.name,
    phone: formData.phone || undefined,
    state: formData.state,
    zip: formData.zip,
  });

  const handleGetShippingRates = async () => {
    const address = z
      .object({
        address: z.string().trim().min(1, "Street address is required"),
        city: z.string().trim().min(1, "City is required"),
        state: z.string().trim().min(1, "State is required"),
        zip: z.string().trim().min(3, "Enter a valid ZIP code"),
      })
      .safeParse({
        address: formData.address,
        city: formData.city,
        state: formData.state,
        zip: formData.zip,
      });
    if (!formData.name || !formData.email || !address.success) {
      toast.error(
        address.success === false
          ? (address.error.issues[0]?.message ??
              "Complete the shipping address to see delivery rates")
          : "Complete the shipping address to see delivery rates"
      );
      return;
    }

    setIsLoadingRates(true);
    try {
      const result = await getCheckoutShippingRates({
        data: {
          guestItems: session
            ? undefined
            : getGuestCart().map((item) => ({
                productId: item.productId,
                quantity: item.quantity,
                size: item.size,
              })),
          shippingAddress: getShippingAddressPayload(),
        },
      });

      if (!result.success) {
        toast.error(
          result.messages.join(", ") || "Shipping address is invalid"
        );
        setShippingRates([]);
        setSelectedRateId("");
        return;
      }

      setShippingRates(result.rates);
      setSelectedRateId(result.rates[0]?.objectId ?? "");
      toast.success("Shipping rates updated");
    } catch {
      toast.error("Failed to retrieve shipping rates");
    } finally {
      setIsLoadingRates(false);
    }
  };

  const handleSubmit = async () => {
    const contactInfo = z
      .object({
        email: z.email("Invalid email address"),
        name: z.string().min(1, "Full name is required"),
        phone: optionalPhoneSchema,
      })
      .safeParse({
        email: formData.email,
        name: formData.name,
        phone: formData.phone || undefined,
      });
    if (!contactInfo.success) {
      toast.error(
        contactInfo.error.issues[0]?.message ?? "Check your contact info"
      );
      return;
    }
    // Workshop seats are tied to an account — guests must sign in first
    const hasWorkshop = cartItems.some(
      (item) => item.product.categoryId === "cat-workshops"
    );
    if (hasWorkshop && !session) {
      toast.error("Please sign in to reserve your workshop seat");
      await router.navigate({
        search: { redirect: "/checkout" },
        to: "/login",
      });
      return;
    }
    if (deliveryMethod === "shipping") {
      const address = z
        .object({
          address: z.string().trim().min(1, "Street address is required"),
          city: z.string().trim().min(1, "City is required"),
          state: z.string().trim().min(1, "State is required"),
          zip: z.string().trim().min(3, "Enter a valid ZIP code"),
        })
        .safeParse({
          address: formData.address,
          city: formData.city,
          state: formData.state,
          zip: formData.zip,
        });
      if (!address.success) {
        toast.error(
          address.error.issues[0]?.message ??
            "Please fill in your shipping address"
        );
        return;
      }
      const validation = await validateConsignmentAddress({
        data: {
          city: formData.city.trim(),
          state: formData.state.trim(),
          street: formData.address.trim(),
          zip: formData.zip.trim(),
        },
      });
      if (!validation.success) {
        toast.error(validation.message);
        return;
      }
    }
    if (deliveryMethod === "shipping" && !selectedShippingRate) {
      toast.error("Please choose a shipping rate");
      return;
    }

    let committed = false;
    let redirecting = false;
    setIsSubmitting(true);
    try {
      const payload: {
        deliveryMethod: "pickup" | "shipping";
        email: string;
        name: string;
        phone?: string;
        selectedShippingRate?: {
          amount: string;
          objectId: string;
          provider: string;
          servicelevelName: string;
          shipmentObjectId?: string;
        };
        shippingAddress?: {
          address: string;
          city: string;
          email: string;
          name: string;
          phone?: string;
          state: string;
          zip: string;
        };
        guestItems?: {
          productId: string;
          quantity: number;
          size: string | null;
        }[];
      } = {
        deliveryMethod,
        email: formData.email,
        name: formData.name,
        phone: formData.phone || undefined,
        selectedShippingRate: selectedShippingRate
          ? {
              amount: selectedShippingRate.amount,
              objectId: selectedShippingRate.objectId,
              provider: selectedShippingRate.provider,
              servicelevelName: selectedShippingRate.servicelevel.name,
              shipmentObjectId: selectedShippingRate.shipmentObjectId,
            }
          : undefined,
        shippingAddress:
          deliveryMethod === "shipping"
            ? getShippingAddressPayload()
            : undefined,
      };

      if (!session) {
        payload.guestItems = getGuestCart().map((item) => ({
          productId: item.productId,
          quantity: item.quantity,
          size: item.size,
        }));
      }

      const result = await createOrder({ data: { ...payload, checkoutKey } });
      committed = true;
      if (result.checkoutUrl) {
        redirecting = true;
        setIsRedirecting(true);
        window.location.assign(result.checkoutUrl);
        return;
      }
      setOrderNumber(result.orderNumber);
      setOrderComplete(true);

      clearGuestCart();
      setGuestItems([]);
      await queryClient.invalidateQueries({ queryKey: ["cart"] });
      await queryClient.invalidateQueries({ queryKey: ["cart-count"] });
      await queryClient.invalidateQueries({ queryKey: ["admin"] });
      await router.invalidate({ sync: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message.includes("expired")) {
        setCheckoutKey(crypto.randomUUID());
      }
      toast.error(
        committed
          ? "Order confirmed. Refresh to update your cart."
          : message || "Could not start checkout. Check availability or retry."
      );
    } finally {
      if (!redirecting) {
        setIsSubmitting(false);
        setIsRedirecting(false);
      }
    }
  };

  if (orderComplete) {
    return (
      <div className="container mx-auto max-w-7xl px-4 py-20 text-center">
        <div className="max-w-md mx-auto space-y-6">
          <div className="w-20 h-20 mx-auto rounded-full bg-gold/10 flex items-center justify-center">
            <span className="font-display text-3xl text-gold">R</span>
          </div>
          <div className="space-y-2">
            <h1 className="font-display text-2xl text-foreground">
              Order Confirmed
            </h1>
            <p className="text-muted-foreground">
              Thank you for your order! Your payment is confirmed and your
              receipt is available from Stripe.
            </p>
            <p className="text-sm text-gold font-medium">
              Order #{orderNumber}
            </p>
          </div>
          <Link to="/shop">
            <Button className="bg-gold text-primary-foreground hover:bg-gold-dark">
              Continue Shopping
            </Button>
          </Link>
        </div>
      </div>
    );
  }

  if (isResolvingReturn) {
    return (
      <div className="container mx-auto max-w-7xl px-4 lg:px-8 py-20 text-center">
        <h1 className="font-display text-2xl text-foreground mb-4">
          Confirming your checkout…
        </h1>
        <p className="text-muted-foreground">
          Please wait while we verify your payment with Stripe.
        </p>
      </div>
    );
  }

  if (!session && isLoadingGuest) {
    return (
      <div className="container mx-auto max-w-7xl px-4 lg:px-8 py-8">
        <p className="text-muted-foreground">Loading cart...</p>
      </div>
    );
  }

  if (cartItems.length === 0) {
    return (
      <div className="container mx-auto max-w-7xl px-4 py-20 text-center">
        <div className="mx-auto mb-6 max-w-md">{statusBanner}</div>
        <h1 className="font-display text-2xl text-foreground mb-4">
          Your cart is empty
        </h1>
        {unavailableGuestCount > 0 && (
          <p
            role="status"
            className="mx-auto mb-6 max-w-md text-sm text-amber-300"
          >
            {unavailableGuestCount === 1
              ? "1 item in your cart is no longer available and was removed."
              : `${unavailableGuestCount} items in your cart are no longer available and were removed.`}
          </p>
        )}
        <Link to="/shop">
          <Button className="bg-gold text-primary-foreground hover:bg-gold-dark">
            Continue Shopping
          </Button>
        </Link>
      </div>
    );
  }

  return (
    <div className="container mx-auto max-w-7xl px-4 lg:px-8 py-8">
      <Link
        to="/cart"
        className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-gold transition-colors mb-8"
      >
        <ArrowLeft className="h-4 w-4" />
        Back to Cart
      </Link>

      <h1 className="font-display text-3xl font-light text-foreground mb-8">
        Checkout
      </h1>

      {statusBanner}

      {unavailableGuestCount > 0 && (
        <div
          role="status"
          className="mb-6 rounded-xl border border-amber-400/30 bg-amber-400/5 p-4 text-sm text-amber-300"
        >
          {unavailableGuestCount === 1
            ? "1 item in your cart is no longer available and was removed."
            : `${unavailableGuestCount} items in your cart are no longer available and were removed.`}
        </div>
      )}

      <div className="grid lg:grid-cols-3 gap-12">
        {/* Form */}
        <div className="lg:col-span-2 space-y-8">
          {/* Contact Info */}
          <div className="p-6 rounded-xl border border-gold/10 bg-card space-y-4">
            <h2 className="font-display text-lg text-foreground">
              Contact Information
            </h2>
            <div className="grid sm:grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="name">
                  Full Name <RequiredMark />
                </Label>
                <Input
                  id="name"
                  value={formData.name}
                  onChange={(e) =>
                    setFormData({ ...formData, name: e.target.value })
                  }
                  className="bg-background border-gold/10"
                  placeholder="Jane Doe"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="email">
                  Email <RequiredMark />
                </Label>
                <Input
                  id="email"
                  type="email"
                  value={formData.email}
                  onChange={(e) =>
                    setFormData({ ...formData, email: e.target.value })
                  }
                  className="bg-background border-gold/10"
                  placeholder="jane@example.com"
                />
              </div>
              <div className="space-y-2 sm:col-span-2">
                <Label htmlFor="phone">Phone</Label>
                <Input
                  id="phone"
                  inputMode="tel"
                  autoComplete="tel"
                  maxLength={14}
                  value={formData.phone}
                  onChange={(e) =>
                    setFormData({
                      ...formData,
                      phone: formatPhoneNumber(e.target.value),
                    })
                  }
                  className="bg-background border-gold/10"
                  placeholder="(501) 404-8696"
                />
              </div>
            </div>
          </div>

          {/* Delivery Method */}
          <div className="p-6 rounded-xl border border-gold/10 bg-card space-y-4">
            <h2 className="font-display text-lg text-foreground">
              Delivery Method
            </h2>
            <RadioGroup
              value={deliveryMethod}
              onValueChange={(v) =>
                setDeliveryMethod(v as "pickup" | "shipping")
              }
            >
              <div
                className={`flex items-start gap-4 p-4 rounded-lg border transition-colors ${deliveryMethod === "pickup" ? "border-gold bg-gold/5" : "border-gold/10"}`}
              >
                <RadioGroupItem value="pickup" id="pickup" />
                <div className="flex-1">
                  <Label
                    htmlFor="pickup"
                    className="flex items-center gap-2 cursor-pointer"
                  >
                    <MapPin className="h-4 w-4 text-gold" />
                    <span className="font-medium">In-Store Pickup</span>
                    <span className="ml-auto text-gold font-medium">Free</span>
                  </Label>
                  <p className="text-sm text-muted-foreground mt-1 ml-6">
                    Pick up your order at our boutique during business hours.
                    <br />
                    {pickupAddress}
                  </p>
                </div>
              </div>
              <div
                className={`flex items-start gap-4 p-4 rounded-lg border transition-colors ${deliveryMethod === "shipping" ? "border-gold bg-gold/5" : "border-gold/10"}`}
              >
                <RadioGroupItem value="shipping" id="shipping" />
                <div className="flex-1">
                  <Label
                    htmlFor="shipping"
                    className="flex items-center gap-2 cursor-pointer"
                  >
                    <Truck className="h-4 w-4 text-gold" />
                    <span className="font-medium">Shipping</span>
                    <span className="ml-auto text-muted-foreground">$9.99</span>
                  </Label>
                  <p className="text-sm text-muted-foreground mt-1 ml-6">
                    Standard delivery to your address.
                  </p>
                </div>
              </div>
            </RadioGroup>
          </div>

          {/* Shipping Address */}
          {deliveryMethod === "shipping" && (
            <div className="p-6 rounded-xl border border-gold/10 bg-card space-y-4">
              <h2 className="font-display text-lg text-foreground">
                Shipping Address
              </h2>
              <div className="grid sm:grid-cols-2 gap-4">
                <div className="space-y-2 sm:col-span-2">
                  <AddressAutocomplete
                    id="checkout-address-search"
                    onChange={(value) => {
                      setAddressSearch(value);
                      setFormData({ ...formData, address: value });
                      setShippingRates([]);
                      setSelectedRateId("");
                    }}
                    onSelect={(selected) => {
                      setAddressSearch(selected.street);
                      setFormData({
                        ...formData,
                        address: selected.street,
                        city: selected.city,
                        state: selected.state,
                        zip: selected.zip,
                      });
                      setShippingRates([]);
                      setSelectedRateId("");
                    }}
                    value={addressSearch || formData.address}
                  />
                </div>
                <div className="space-y-2 sm:col-span-2">
                  <Label htmlFor="address">
                    Street Address <RequiredMark />
                  </Label>
                  <Input
                    id="address"
                    autoComplete="street-address"
                    placeholder="123 Main St, Apt 4"
                    value={formData.address}
                    onChange={(e) => {
                      setFormData({ ...formData, address: e.target.value });
                      setAddressSearch(e.target.value);
                      setShippingRates([]);
                      setSelectedRateId("");
                    }}
                    className="bg-background border-gold/10"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="city">
                    City <RequiredMark />
                  </Label>
                  <Input
                    id="city"
                    value={formData.city}
                    onChange={(e) => {
                      setFormData({ ...formData, city: e.target.value });
                      setShippingRates([]);
                      setSelectedRateId("");
                    }}
                    className="bg-background border-gold/10"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="state">
                    State <RequiredMark />
                  </Label>
                  <Input
                    id="state"
                    autoComplete="address-level1"
                    maxLength={2}
                    placeholder="AR"
                    value={formData.state}
                    onChange={(e) => {
                      setFormData({
                        ...formData,
                        state: e.target.value
                          .toUpperCase()
                          .replaceAll(/[^A-Z]/g, ""),
                      });
                      setShippingRates([]);
                      setSelectedRateId("");
                    }}
                    className="bg-background border-gold/10 uppercase"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="zip">
                    ZIP Code <RequiredMark />
                  </Label>
                  <Input
                    id="zip"
                    autoComplete="postal-code"
                    inputMode="numeric"
                    maxLength={10}
                    placeholder="72113"
                    value={formData.zip}
                    onChange={(e) => {
                      setFormData({
                        ...formData,
                        zip: e.target.value.replaceAll(/[^\d-]/g, ""),
                      });
                      setSelectedRateId("");
                      setShippingRates([]);
                    }}
                    className="bg-background border-gold/10"
                  />
                </div>
              </div>
              <Button
                variant="outline"
                className="border-gold/20 text-gold hover:bg-gold/10"
                disabled={isLoadingRates}
                onClick={handleGetShippingRates}
              >
                {isLoadingRates ? "Checking Rates..." : "Check Shipping Rates"}
              </Button>
              {shippingRates.length > 0 && (
                <RadioGroup
                  value={selectedRateId}
                  onValueChange={setSelectedRateId}
                  className="space-y-2"
                >
                  {shippingRates.map((rate) => (
                    <div
                      key={rate.objectId}
                      className={`flex items-center gap-3 rounded-lg border p-3 ${selectedRateId === rate.objectId ? "border-gold bg-gold/5" : "border-gold/10"}`}
                    >
                      <RadioGroupItem
                        value={rate.objectId}
                        id={`rate-${rate.objectId}`}
                      />
                      <Label
                        htmlFor={`rate-${rate.objectId}`}
                        className="flex flex-1 cursor-pointer items-center justify-between gap-3"
                      >
                        <span>
                          <span className="block text-sm font-medium">
                            {rate.provider} {rate.servicelevel.name}
                          </span>
                          <span className="block text-xs text-muted-foreground">
                            {rate.durationTerms || "Delivery estimate varies"}
                          </span>
                        </span>
                        <span className="font-mono text-sm text-gold">
                          ${Number(rate.amount).toFixed(2)}
                        </span>
                      </Label>
                    </div>
                  ))}
                </RadioGroup>
              )}
            </div>
          )}

          {/* Payment (Mock) */}
          <div className="p-6 rounded-xl border border-gold/10 bg-card space-y-4">
            <h2 className="font-display text-lg text-foreground">Payment</h2>
            <div className="flex items-center gap-3 p-4 rounded-lg border border-dashed border-gold/20 bg-gold/5">
              <CreditCard className="h-5 w-5 text-gold" />
              <div>
                <p className="text-sm font-medium text-foreground">
                  Secure Payment
                </p>
                <p className="text-xs text-muted-foreground">
                  Payment processing will be integrated soon. For now, orders
                  are created for review.
                </p>
              </div>
            </div>
          </div>
        </div>

        {/* Order Summary */}
        <div className="space-y-6">
          <div className="p-6 rounded-xl border border-gold/10 bg-card space-y-4">
            <h2 className="font-display text-xl text-foreground">
              Order Summary
            </h2>
            <Separator className="bg-gold/10" />

            <div className="space-y-3">
              {cartItems.map(
                (item: {
                  id: string;
                  product: {
                    title: string;
                    images: { url: string }[];
                    salePrice: number | null;
                    price: number;
                  };
                  quantity: number;
                }) => {
                  const price = item.product.salePrice ?? item.product.price;
                  return (
                    <div key={item.id} className="flex gap-3">
                      <div className="w-14 h-14 rounded-lg overflow-hidden shrink-0 bg-muted">
                        {item.product.images[0] ? (
                          <img
                            src={item.product.images[0].url}
                            alt=""
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <div className="h-full w-full flex items-center justify-center">
                            <span className="font-display text-sm text-gold/20">
                              R
                            </span>
                          </div>
                        )}
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-medium text-foreground line-clamp-1">
                          {item.product.title}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          Qty: {item.quantity}
                        </p>
                      </div>
                      <p className="text-sm text-gold">
                        ${(price * item.quantity).toFixed(2)}
                      </p>
                    </div>
                  );
                }
              )}
            </div>

            <Separator className="bg-gold/10" />

            <div className="space-y-2">
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">Subtotal</span>
                <span className="text-foreground">${subtotal.toFixed(2)}</span>
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">Shipping</span>
                <span className="text-foreground">
                  ${resolvedShippingCost.toFixed(2)}
                </span>
              </div>
            </div>

            <Separator className="bg-gold/10" />

            <div className="flex justify-between">
              <span className="font-medium text-foreground">Total</span>
              <span className="font-semibold text-gold text-lg">
                ${total.toFixed(2)}
              </span>
            </div>

            <Button
              className="w-full bg-gold text-primary-foreground hover:bg-gold-dark"
              disabled={isSubmitting || isRedirecting}
              onClick={handleSubmit}
            >
              {isSubmitting || isRedirecting
                ? "Starting secure checkout..."
                : "Continue to Secure Checkout"}
            </Button>
            <p className="text-center text-xs text-muted-foreground">
              Payment is completed on Stripe&apos;s secure hosted Checkout.
              Prices, inventory and workshop seats are verified on our server
              before payment.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

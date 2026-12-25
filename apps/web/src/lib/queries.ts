import { queryOptions } from "@tanstack/react-query";

import {
  adminGetStats,
  adminGetProducts,
  adminGetOrders,
  adminGetEvents,
  adminGetAlterations,
  adminGetPromotions,
  adminGetOrderById,
  adminGetAlterationById,
  adminGetEventById,
  adminGetCustomers,
  adminGetAbandonedCarts,
  adminGetShippoSettings,
  adminGetBusinessSetupState,
} from "@/functions/admin";
import { getCart } from "@/functions/cart";
import {
  adminGetConsignmentItem,
  adminGetConsignmentOverview,
  adminGetQuickIntakeDraft,
  adminGetUnlinkedProducts,
} from "@/functions/consignment";
import { adminGetIntakes, getMyIntakes } from "@/functions/intake";
import {
  adminGetMembershipPlans,
  adminGetWorkshopBundles,
  getMyMembership,
  getWorkshopOffers,
} from "@/functions/memberships";
import {
  adminGetAuditLog,
  adminGetMyStaffContext,
  adminGetShifts,
  adminGetStaffList,
  getMyShifts,
} from "@/functions/staff";
import {
  getCategories,
  getFeaturedProducts,
  getNewArrivals,
  getProducts,
  getProductBySlug,
  getProductBrands,
  getAvailableSizes,
  getEvents,
  getEventBySlug,
  getPromotions,
  getFooterContact,
} from "@/functions/store";

export const storeKeys = {
  all: ["store"] as const,
  brands: () => [...storeKeys.all, "brands"] as const,
  categories: () => [...storeKeys.all, "categories"] as const,
  event: (slug: string) => [...storeKeys.all, "event", slug] as const,
  events: () => [...storeKeys.all, "events"] as const,
  featured: () => [...storeKeys.all, "featured"] as const,
  footerContact: () => [...storeKeys.all, "footerContact"] as const,
  myIntakes: () => [...storeKeys.all, "myIntakes"] as const,
  myMembership: () => [...storeKeys.all, "myMembership"] as const,
  myShifts: () => [...storeKeys.all, "myShifts"] as const,
  newArrivals: () => [...storeKeys.all, "newArrivals"] as const,
  product: (slug: string) => [...storeKeys.all, "product", slug] as const,
  products: (filters: Record<string, unknown>) =>
    [...storeKeys.all, "products", filters] as const,
  promotions: (location?: string) =>
    [...storeKeys.all, "promotions", location ?? "all"] as const,
  sizes: () => [...storeKeys.all, "sizes"] as const,
  workshopOffers: () => [...storeKeys.all, "workshopOffers"] as const,
};

export const adminKeys = {
  abandonedCarts: () => [...adminKeys.all, "abandonedCarts"] as const,
  all: ["admin"] as const,
  alteration: (id: string) => [...adminKeys.all, "alteration", id] as const,
  alterations: () => [...adminKeys.all, "alterations"] as const,
  bundles: () => [...adminKeys.all, "bundles"] as const,
  consignmentItem: (id: string) =>
    [...adminKeys.all, "consignment", "item", id] as const,
  consignmentOverview: () => [...adminKeys.all, "consignment"] as const,
  consignmentProducts: () =>
    [...adminKeys.all, "consignment", "products"] as const,
  customers: () => [...adminKeys.all, "customers"] as const,
  event: (id: string) => [...adminKeys.all, "event", id] as const,
  events: () => [...adminKeys.all, "events"] as const,
  intakes: () => [...adminKeys.all, "intakes"] as const,
  membershipPlans: () => [...adminKeys.all, "membershipPlans"] as const,
  order: (orderId: string) => [...adminKeys.all, "order", orderId] as const,
  orders: () => [...adminKeys.all, "orders"] as const,
  products: () => [...adminKeys.all, "products"] as const,
  promotions: () => [...adminKeys.all, "promotions"] as const,
  quickIntakeDraft: (id: string) =>
    [...adminKeys.all, "quickIntakeDraft", id] as const,
  shifts: () => [...adminKeys.all, "shifts"] as const,
  shippoSettings: () => [...adminKeys.all, "shippoSettings"] as const,
  staff: () => [...adminKeys.all, "staff"] as const,
  staffAudit: () => [...adminKeys.all, "audit"] as const,
  staffMe: () => [...adminKeys.all, "staffMe"] as const,
  stats: () => [...adminKeys.all, "stats"] as const,
};

export const cartKeys = {
  all: ["cart"] as const,
  items: () => [...cartKeys.all, "items"] as const,
};

export const categoriesQueryOptions = () =>
  queryOptions({
    queryFn: () => getCategories(),
    queryKey: storeKeys.categories(),
  });

export const featuredProductsQueryOptions = () =>
  queryOptions({
    queryFn: () => getFeaturedProducts(),
    queryKey: storeKeys.featured(),
  });

export const newArrivalsQueryOptions = () =>
  queryOptions({
    queryFn: () => getNewArrivals(),
    queryKey: storeKeys.newArrivals(),
  });

export const productsQueryOptions = (filters: {
  brand?: string;
  category?: string;
  condition?: string;
  gender?: string;
  page?: number;
  search?: string;
  size?: string;
  sort?: "newest" | "price_asc" | "price_desc" | "name";
}) =>
  queryOptions({
    queryFn: () =>
      getProducts({
        data: {
          ...filters,
          limit: 12,
          page: filters.page ?? 1,
        },
      }),
    queryKey: storeKeys.products(filters),
  });

export const productBySlugQueryOptions = (slug: string) =>
  queryOptions({
    queryFn: () => getProductBySlug({ data: slug }),
    queryKey: storeKeys.product(slug),
  });

export const productBrandsQueryOptions = () =>
  queryOptions({
    queryFn: () => getProductBrands(),
    queryKey: storeKeys.brands(),
  });

export const availableSizesQueryOptions = () =>
  queryOptions({
    queryFn: () => getAvailableSizes(),
    queryKey: storeKeys.sizes(),
  });

export const eventsQueryOptions = () =>
  queryOptions({
    queryFn: () => getEvents(),
    queryKey: storeKeys.events(),
  });

export const eventBySlugQueryOptions = (slug: string) =>
  queryOptions({
    queryFn: () => getEventBySlug({ data: slug }),
    queryKey: storeKeys.event(slug),
  });

export const promotionsQueryOptions = (location?: string) =>
  queryOptions({
    queryFn: () =>
      getPromotions({
        data: location as "homepage" | "shop" | "both" | undefined,
      }),
    queryKey: storeKeys.promotions(location),
  });

export const adminStatsQueryOptions = () =>
  queryOptions({
    queryFn: () => adminGetStats(),
    queryKey: adminKeys.stats(),
  });

export const adminProductsQueryOptions = () =>
  queryOptions({
    queryFn: () => adminGetProducts(),
    queryKey: adminKeys.products(),
  });

export const adminOrdersQueryOptions = () =>
  queryOptions({
    queryFn: () => adminGetOrders(),
    queryKey: adminKeys.orders(),
  });

export const adminEventsQueryOptions = () =>
  queryOptions({
    queryFn: () => adminGetEvents(),
    queryKey: adminKeys.events(),
  });

export const adminBundlesQueryOptions = () =>
  queryOptions({
    queryFn: () => adminGetWorkshopBundles(),
    queryKey: adminKeys.bundles(),
  });

export const adminMembershipPlansQueryOptions = () =>
  queryOptions({
    queryFn: () => adminGetMembershipPlans(),
    queryKey: adminKeys.membershipPlans(),
  });

export const workshopOffersQueryOptions = () =>
  queryOptions({
    queryFn: () => getWorkshopOffers(),
    queryKey: storeKeys.workshopOffers(),
  });

export const myMembershipQueryOptions = () =>
  queryOptions({
    queryFn: () => getMyMembership(),
    queryKey: storeKeys.myMembership(),
  });

export const adminAlterationsQueryOptions = () =>
  queryOptions({
    queryFn: () => adminGetAlterations(),
    queryKey: adminKeys.alterations(),
  });

export const adminPromotionsQueryOptions = () =>
  queryOptions({
    queryFn: () => adminGetPromotions(),
    queryKey: adminKeys.promotions(),
  });

export const cartQueryOptions = () =>
  queryOptions({
    queryFn: () => getCart(),
    queryKey: cartKeys.items(),
  });

export const footerContactQueryOptions = () =>
  queryOptions({
    gcTime: 1000 * 60 * 60 * 24,
    queryFn: () => getFooterContact(),
    queryKey: storeKeys.footerContact(),
    staleTime: 1000 * 60 * 60,
  });

export const adminOrderByIdQueryOptions = (orderId: string) =>
  queryOptions({
    queryFn: () => adminGetOrderById({ data: orderId }),
    queryKey: adminKeys.order(orderId),
  });

export const adminAlterationByIdQueryOptions = (id: string) =>
  queryOptions({
    queryFn: () => adminGetAlterationById({ data: id }),
    queryKey: adminKeys.alteration(id),
  });

export const adminEventByIdQueryOptions = (id: string) =>
  queryOptions({
    queryFn: () => adminGetEventById({ data: id }),
    queryKey: adminKeys.event(id),
  });

export const adminCustomersQueryOptions = () =>
  queryOptions({
    queryFn: () => adminGetCustomers(),
    queryKey: adminKeys.customers(),
  });

export const adminAbandonedCartsQueryOptions = () =>
  queryOptions({
    queryFn: () => adminGetAbandonedCarts(),
    queryKey: adminKeys.abandonedCarts(),
  });

export const adminShippoSettingsQueryOptions = () =>
  queryOptions({
    queryFn: () => adminGetShippoSettings(),
    queryKey: adminKeys.shippoSettings(),
  });

export const adminBusinessSetupQueryOptions = () =>
  queryOptions({
    queryFn: () => adminGetBusinessSetupState(),
    queryKey: [...adminKeys.all, "businessSetup"] as const,
  });

export const adminStaffListQueryOptions = () =>
  queryOptions({
    queryFn: () => adminGetStaffList(),
    queryKey: adminKeys.staff(),
  });

export const adminStaffMeQueryOptions = () =>
  queryOptions({
    queryFn: () => adminGetMyStaffContext(),
    queryKey: adminKeys.staffMe(),
  });

export const adminShiftsQueryOptions = () =>
  queryOptions({
    queryFn: () => adminGetShifts(),
    queryKey: adminKeys.shifts(),
  });

export const myShiftsQueryOptions = () =>
  queryOptions({
    queryFn: () => getMyShifts(),
    queryKey: storeKeys.myShifts(),
  });

export const adminAuditLogQueryOptions = () =>
  queryOptions({
    queryFn: () => adminGetAuditLog(),
    queryKey: adminKeys.staffAudit(),
  });

export const adminIntakesQueryOptions = () =>
  queryOptions({
    queryFn: () => adminGetIntakes(),
    queryKey: adminKeys.intakes(),
  });

export const myIntakesQueryOptions = () =>
  queryOptions({
    queryFn: () => getMyIntakes(),
    queryKey: storeKeys.myIntakes(),
  });

export const adminConsignmentOverviewQueryOptions = () =>
  queryOptions({
    queryFn: () => adminGetConsignmentOverview(),
    queryKey: adminKeys.consignmentOverview(),
  });

export const adminConsignmentItemQueryOptions = (id: string) =>
  queryOptions({
    queryFn: () => adminGetConsignmentItem({ data: id }),
    queryKey: adminKeys.consignmentItem(id),
  });

export const adminQuickIntakeDraftQueryOptions = (id: string) =>
  queryOptions({
    queryFn: () => adminGetQuickIntakeDraft({ data: id }),
    queryKey: adminKeys.quickIntakeDraft(id),
  });

export const adminUnlinkedProductsQueryOptions = () =>
  queryOptions({
    queryFn: () => adminGetUnlinkedProducts(),
    queryKey: adminKeys.consignmentProducts(),
  });

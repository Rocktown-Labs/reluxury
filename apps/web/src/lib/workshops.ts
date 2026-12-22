export const WORKSHOP_PRODUCT_CATEGORY_ID = "cat-workshops";

type DateInput = Date | number | string | null | undefined;

export const getDateValue = (value: DateInput): number | null => {
  if (!value) {
    return null;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.getTime();
  }

  if (typeof value === "number") {
    return value;
  }

  const parsed = new Date(value).getTime();
  return Number.isNaN(parsed) ? null : parsed;
};

export const isUpcomingWorkshop = (
  value: DateInput,
  now: Date = new Date()
): boolean => {
  const workshopTime = getDateValue(value);
  if (workshopTime === null) {
    return false;
  }

  const todayStart = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate()
  ).getTime();
  return workshopTime >= todayStart;
};

export interface HomepageWorkshop {
  isActive?: boolean;
  startDate: DateInput;
}

/**
 * Selects published, upcoming workshops for the homepage in date order.
 * Sold-out workshops stay visible so visitors see their real availability.
 */
export function selectHomepageWorkshops<T extends HomepageWorkshop>(
  workshops: T[],
  options: { limit?: number; now?: Date } = {}
): T[] {
  const now = options.now ?? new Date();
  const limit = options.limit ?? 3;
  return (
    [...workshops]
      .filter(
        (workshop) =>
          workshop.isActive !== false &&
          isUpcomingWorkshop(workshop.startDate, now)
      )
      // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 target
      .sort(
        (a, b) =>
          (getDateValue(a.startDate) ?? 0) - (getDateValue(b.startDate) ?? 0)
      )
      .slice(0, limit)
  );
}

export function reservedSeats(
  registrations: { status: string; seats: number }[] = []
) {
  return registrations.reduce(
    (total, reg) => total + (reg.status === "cancelled" ? 0 : reg.seats),
    0
  );
}

export function paidSeats(
  registrations: {
    paymentStatus: string;
    seats: number;
    status: string;
  }[] = []
) {
  return registrations.reduce(
    (total, reg) =>
      total +
      (reg.status === "cancelled" || reg.paymentStatus !== "paid"
        ? 0
        : reg.seats),
    0
  );
}

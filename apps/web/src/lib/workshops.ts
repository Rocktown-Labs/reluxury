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

export const isUpcomingWorkshop = (value: DateInput): boolean => {
  const workshopTime = getDateValue(value);
  if (workshopTime === null) {
    return false;
  }

  const now = new Date();
  const todayStart = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate()
  ).getTime();
  return workshopTime >= todayStart;
};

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

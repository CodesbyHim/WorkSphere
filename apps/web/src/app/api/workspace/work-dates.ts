const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" });
const localDay = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
export const localDate = (value: string) => localDay.format(new Date(value));
const timestamp = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
export const dueDate = (value: string | null) => value ? day.format(new Date(value.slice(0, 10) + "T00:00:00Z")) : "No due date";
export const localTimestamp = (value: string) => timestamp.format(new Date(value));

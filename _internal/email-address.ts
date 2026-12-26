import { z } from "zod";

export const EMAIL_ADDRESS_PATTERN =
  /^[A-Za-z0-9._%+-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

export function emailAddress() {
  return z.string().regex(EMAIL_ADDRESS_PATTERN, "must be an email address");
}

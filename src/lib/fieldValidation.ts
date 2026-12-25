import { z } from 'zod';

/** Field labels keyed by zod issue path, used to name the offending field. */
export const FIELD_LABELS: Record<string, string> = {
  name: 'Full name',
  email: 'Work email',
  password: 'Password',
  organizationName: 'Organization',
  inviteName: 'Full name',
  inviteEmail: 'Work email',
  department: 'Department',
  approvalLimitUsd: 'Approval limit',
};

export const registerSchema = z.object({
  name: z.string().trim().min(2, 'Please enter your full name.').max(80, 'Full name must be 80 characters or fewer.'),
  email: z.string().email('Please enter a valid work email address.'),
  password: z
    .string()
    .min(10, 'Password must be at least 10 characters.')
    .max(200, 'Password must be 200 characters or fewer.')
    .refine((v) => /[A-Za-z]/.test(v), { message: 'Password must include a letter.' })
    .refine((v) => /[0-9]/.test(v), { message: 'Password must include a number.' }),
  organizationName: z
    .string()
    .trim()
    .min(2, 'Please enter your organization name.')
    .max(100, 'Organization name must be 100 characters or fewer.'),
});

export const loginSchema = z.object({
  email: z.string().email('Please enter a valid work email address.'),
  password: z.string().min(1, 'Please enter your password.').max(200, 'Password must be 200 characters or fewer.'),
});

export const inviteSchema = z.object({
  name: z.string().trim().min(2, 'Please enter the member full name.').max(80, 'Full name must be 80 characters or fewer.'),
  email: z.string().email('Please enter a valid work email address.'),
  department: z.string().trim().min(2, 'Please enter a department.').max(60, 'Department must be 60 characters or fewer.'),
  approvalLimitUsd: z.number().min(0, 'Approval limit must be 0 or more.').max(500000, 'Approval limit must be 500000 or less.'),
});

export const governanceSchema = z.object({
  monthlyBudgetUsd: z
    .number()
    .min(1000, 'Monthly budget must be at least $1,000.')
    .max(100_000_000, 'Monthly budget must be $100,000,000 or less.'),
  requireHumanApprovalAboveUsd: z
    .number()
    .min(0, 'Approval threshold must be 0 or more.')
    .max(100_000_000, 'Approval threshold must be $100,000,000 or less.'),
});

export type FieldErrors = Record<string, string>;

/**
 * Validate form values against a zod schema and return per-field errors keyed
 * by the zod issue path (joined with "."). Empty record means valid.
 */
export function validateFields(schema: z.ZodTypeAny, values: Record<string, unknown>): FieldErrors {
  const result = schema.safeParse(values);
  if (result.success) return {};
  const errors: FieldErrors = {};
  for (const issue of result.error.issues) {
    const path = issue.path.map(String).join('.');
    if (!path) continue;
    if (!errors[path]) errors[path] = issue.message;
  }
  return errors;
}

/** Friendly sentence naming the first failing field, for alerts/toasts. */
export function fieldAlert(errors: FieldErrors): string {
  const first = Object.keys(errors)[0];
  if (!first) return '';
  const label = FIELD_LABELS[first.split('.')[0]] || first;
  return `${label}: ${errors[first]}`;
}

import { z } from 'zod';
import {
  hardenObjectSchema,
  hasNoLoneSurrogates,
  HttpUrlSchema,
  UUIDv7Schema,
} from './common.schema.js';

/**
 * User-related schemas
 */

export const UserRoleSchema = z.enum(['user', 'moderator', 'admin']);

export const UserSchema = hardenObjectSchema(
  z.object({
    id: UUIDv7Schema,
    username: z
      .string()
      .trim()
      .min(3)
      .max(50)
      .refine((v) => hasNoLoneSurrogates(v) && !/\p{Cc}/u.test(v), {
        message: 'Invalid username',
      }),
    email: z.string().max(254).email(),
    firstName: z.string().max(100).refine(hasNoLoneSurrogates).optional(),
    lastName: z.string().max(100).refine(hasNoLoneSurrogates).optional(),
    avatar: HttpUrlSchema.optional(),
    role: UserRoleSchema,
    isActive: z.boolean(),
    emailConfirmed: z.boolean(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  }),
  32
);

export const CreateUserSchema = hardenObjectSchema(
  UserSchema.omit({
    id: true,
    createdAt: true,
    updatedAt: true,
  }).extend({
    password: z.string().min(8).max(100).refine(hasNoLoneSurrogates),
  }),
  32
);

export const UpdateUserSchema = hardenObjectSchema(
  UserSchema.partial().omit({
    id: true,
    createdAt: true,
  }),
  32
);

export const UserLoginSchema = hardenObjectSchema(
  z.object({
    identifier: z.string().trim().min(1).max(254).refine(hasNoLoneSurrogates), // email or username
    password: z.string().min(1).max(256).refine(hasNoLoneSurrogates),
  }),
  16
);

export const UserAuthResponseSchema = hardenObjectSchema(
  z.object({
    jwt: z
      .string()
      .min(1)
      .max(4096)
      .refine(
        (v) => hasNoLoneSurrogates(v) && !/\p{Cc}/u.test(v) && !/\s/.test(v),
        { message: 'Invalid JWT token' }
      ),
    user: UserSchema,
  }),
  16
);

export type User = z.infer<typeof UserSchema>;
export type CreateUser = z.infer<typeof CreateUserSchema>;
export type UpdateUser = z.infer<typeof UpdateUserSchema>;
export type UserLogin = z.infer<typeof UserLoginSchema>;
export type UserAuthResponse = z.infer<typeof UserAuthResponseSchema>;

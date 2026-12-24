import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import { parseWithSchema } from '../http/validation';
import { extractClientIp } from '../middleware/rate-limit';
import {
  HOME_MODULE_IDS,
  hashClientIp,
  serializeHomeModulesJson,
  sortHomeModules,
  USER_LOCALES,
  USER_THEMES,
  type HomeModulePreference,
  type ProfileRepository,
} from '../repositories/m4-types';

const updateMeBodySchema = z
  .object({
    display_name: z
      .string()
      .trim()
      .min(2, 'display_name must be at least 2 characters')
      .max(80, 'display_name must be at most 80 characters'),
  })
  .strict();

const homeModuleItemSchema = z
  .object({
    module_id: z.enum(HOME_MODULE_IDS),
    visible: z.boolean(),
    order: z
      .number()
      .int('order must be an integer between 0 and 5')
      .min(0)
      .max(HOME_MODULE_IDS.length - 1),
  })
  .strict();

const homeModulesArraySchema = z
  .array(homeModuleItemSchema)
  .length(HOME_MODULE_IDS.length, `home_modules must contain exactly ${HOME_MODULE_IDS.length} items`)
  .superRefine((items, ctx) => {
    const seenIds = new Set<string>();
    const seenOrders = new Set<number>();

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      if (seenIds.has(item.module_id)) {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'module_id'],
          message: `Duplicate module_id "${item.module_id}" in home_modules`,
        });
      }
      seenIds.add(item.module_id);

      if (seenOrders.has(item.order)) {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'order'],
          message: `Duplicate order value ${item.order} in home_modules`,
        });
      }
      seenOrders.add(item.order);
    }

    for (const requiredId of HOME_MODULE_IDS) {
      if (!seenIds.has(requiredId)) {
        ctx.addIssue({
          code: 'custom',
          message: `Missing required module_id "${requiredId}" in home_modules`,
        });
      }
    }

    for (let expectedOrder = 0; expectedOrder < HOME_MODULE_IDS.length; expectedOrder += 1) {
      if (!seenOrders.has(expectedOrder)) {
        ctx.addIssue({
          code: 'custom',
          message: `home_modules order values must be a strict permutation of 0..${HOME_MODULE_IDS.length - 1}`,
        });
      }
    }
  });

const updatePreferencesBodySchema = z
  .object({
    locale: z.enum(USER_LOCALES).optional(),
    hide_values: z.boolean().optional(),
    home_modules: homeModulesArraySchema.optional(),
    theme: z.enum(USER_THEMES).optional(),
  })
  .strict()
  .refine(
    (payload) =>
      payload.locale !== undefined ||
      payload.hide_values !== undefined ||
      payload.home_modules !== undefined ||
      payload.theme !== undefined,
    {
      message: 'At least one of locale, hide_values, home_modules, or theme must be provided',
    },
  );

export interface MeRouterOptions {
  readonly profileRepo: ProfileRepository;
}

export function createMeRouter(options: MeRouterOptions): Router {
  const router = Router();
  const { profileRepo } = options;

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const me = await profileRepo.getMe(req.auth.userId);
      res.status(200).json({
        user: {
          id: me.user.id,
          email: me.user.email,
          display_name: me.user.displayName,
          created_at: me.user.createdAt,
        },
        workspaces: me.workspaces.map((ws) => ({
          id: ws.id,
          name: ws.name,
          type: ws.type,
          default_currency: ws.defaultCurrency,
          role: ws.role,
          joined_at: ws.joinedAt,
        })),
        preferences: {
          locale: me.preferences.locale,
          hide_values: me.preferences.hideValues,
          home_modules: serializeHomeModulesJson(me.preferences.homeModules),
          theme: me.preferences.theme,
        },
      });
    }),
  );

  router.patch(
    '/',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const payload = parseWithSchema(updateMeBodySchema, req.body);
      const updatedUser = await profileRepo.updateDisplayName({
        userId: req.auth.userId,
        displayName: payload.display_name,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({
        user: {
          id: updatedUser.id,
          email: updatedUser.email,
          display_name: updatedUser.displayName,
          created_at: updatedUser.createdAt,
        },
      });
    }),
  );

  router.get(
    '/preferences',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const prefs = await profileRepo.getPreferences(req.auth.userId);
      res.status(200).json({
        locale: prefs.locale,
        hide_values: prefs.hideValues,
        home_modules: serializeHomeModulesJson(prefs.homeModules),
        theme: prefs.theme,
        updated_at: prefs.updatedAt,
      });
    }),
  );

  router.patch(
    '/preferences',
    asyncHandler(async (req, res) => {
      if (req.auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const payload = parseWithSchema(updatePreferencesBodySchema, req.body);
      const normalizedHomeModules: HomeModulePreference[] | undefined =
        payload.home_modules !== undefined
          ? sortHomeModules(
              payload.home_modules.map((item) => ({
                moduleId: item.module_id,
                visible: item.visible,
                order: item.order,
              })),
            )
          : undefined;

      const updated = await profileRepo.upsertPreferences({
        userId: req.auth.userId,
        locale: payload.locale,
        hideValues: payload.hide_values,
        homeModules: normalizedHomeModules,
        theme: payload.theme,
        ipHash: hashClientIp(extractClientIp(req)),
      });

      res.status(200).json({
        locale: updated.locale,
        hide_values: updated.hideValues,
        home_modules: serializeHomeModulesJson(updated.homeModules),
        theme: updated.theme,
        updated_at: updated.updatedAt,
      });
    }),
  );

  return router;
}

import { Router } from 'express';
import { asyncHandler } from '../http/async-handler';
import { HttpError } from '../http/errors';
import type { WorkspaceRepository } from '../repositories/types';

export interface WorkspacesRouterOptions {
  readonly workspacesRepo: WorkspaceRepository;
}

export function createWorkspacesRouter(options: WorkspacesRouterOptions): Router {
  const router = Router();
  const { workspacesRepo } = options;

  router.get(
    '/me',
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (auth === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const workspaces = await workspacesRepo.listUserWorkspaces(auth.userId);
      const defaultWorkspaceId = workspaces[0]?.id ?? null;

      res.status(200).json({
        default_workspace_id: defaultWorkspaceId,
        workspaces: workspaces.map((ws) => ({
          id: ws.id,
          name: ws.name,
          type: ws.type,
          default_currency: ws.defaultCurrency,
          role: ws.role,
          joined_at: ws.joinedAt,
        })),
      });
    }),
  );

  return router;
}

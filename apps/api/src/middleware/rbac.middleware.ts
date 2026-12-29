import { Request, Response, NextFunction } from 'express';
import { Types } from 'mongoose';
import { OrgRole } from '@reviewrelay/shared';
import { Membership } from '../models/Membership';
import { Repository, IRepositoryDocument } from '../models/Repository';
import { PullRequest } from '../models/PullRequest';

declare global {
  namespace Express {
    interface Request {
      organizationId?: string;
      userRole?: OrgRole;
      repository?: IRepositoryDocument;
    }
  }
}

function normalizeId(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim();
  }
  return undefined;
}

/**
 * Ensures the authenticated user belongs to the resolved organization and has an allowed role.
 * Resolves organizationId from the actual stored repository/PR when present and rejects
 * conflicting path, query, or body identifiers.
 */
export function requireOrgRole(allowedRoles: OrgRole[] = [OrgRole.OWNER, OrgRole.MEMBER]) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = req.user?.id;
      if (!userId || !Types.ObjectId.isValid(userId)) {
        res.status(401).json({ error: 'Authentication required' });
        return;
      }

      // Collect all candidate organization IDs across params, query, and body
      const candidateOrgIds = [
        normalizeId(req.params.organizationId),
        normalizeId(req.params.orgId),
        normalizeId(req.baseUrl.endsWith('/organizations') ? req.params.id : undefined),
        normalizeId(req.query.organizationId),
        normalizeId(req.body?.organizationId),
      ].filter((id): id is string => Boolean(id));

      for (const candidate of candidateOrgIds) {
        if (!Types.ObjectId.isValid(candidate)) {
          res.status(400).json({ error: 'Invalid organization identifier' });
          return;
        }
      }

      // Ensure no conflicting organizationIds were supplied
      const uniqueOrgIds = Array.from(new Set(candidateOrgIds));
      if (uniqueOrgIds.length > 1) {
        res.status(400).json({ error: 'Conflicting organization identifiers supplied' });
        return;
      }

      let resolvedOrgId: string | undefined = uniqueOrgIds[0];

      // Collect all candidate repository IDs across params, query, and body
      const candidateRepoIds = [
        normalizeId(req.params.repositoryId),
        normalizeId(req.query.repositoryId),
        normalizeId(req.body?.repositoryId),
      ].filter((id): id is string => Boolean(id));

      for (const candidate of candidateRepoIds) {
        if (!Types.ObjectId.isValid(candidate)) {
          res.status(400).json({ error: 'Invalid repository identifier' });
          return;
        }
      }

      const uniqueRepoIds = Array.from(new Set(candidateRepoIds));
      if (uniqueRepoIds.length > 1) {
        res.status(400).json({ error: 'Conflicting repository identifiers supplied' });
        return;
      }

      if (uniqueRepoIds.length === 1) {
        const repo = await Repository.findById(uniqueRepoIds[0]);
        if (!repo) {
          res.status(404).json({ error: 'Repository not found' });
          return;
        }
        const repoOrgId = repo.organizationId.toString();
        if (resolvedOrgId && resolvedOrgId !== repoOrgId) {
          res.status(403).json({
            error: 'Access denied: Repository does not belong to the requested organization',
          });
          return;
        }
        resolvedOrgId = repoOrgId;
        req.repository = repo;
      }

      // If route targets a specific PR (/api/pull-requests/:id), resolve org from stored PR -> Repo
      if (!resolvedOrgId && req.baseUrl.endsWith('/pull-requests') && req.params.id) {
        if (!Types.ObjectId.isValid(req.params.id)) {
          res.status(400).json({ error: 'Invalid pull request identifier' });
          return;
        }
        const pr = await PullRequest.findById(req.params.id);
        if (!pr) {
          res.status(404).json({ error: 'Pull request not found' });
          return;
        }
        const repo = await Repository.findById(pr.repositoryId);
        if (!repo) {
          res.status(404).json({ error: 'Repository not found' });
          return;
        }
        resolvedOrgId = repo.organizationId.toString();
        req.repository = repo;
      }

      if (!resolvedOrgId || !Types.ObjectId.isValid(resolvedOrgId)) {
        res.status(400).json({ error: 'Valid organization identifier required' });
        return;
      }

      const membership = await Membership.findOne({
        userId: new Types.ObjectId(userId),
        organizationId: new Types.ObjectId(resolvedOrgId),
      });

      if (!membership) {
        res.status(403).json({ error: 'Access denied: You are not a member of this organization' });
        return;
      }

      if (!allowedRoles.includes(membership.role)) {
        res.status(403).json({
          error: `Insufficient permissions: Requires ${allowedRoles.join(' or ')} privileges`,
        });
        return;
      }

      req.organizationId = resolvedOrgId;
      req.userRole = membership.role;
      next();
    } catch (err) {
      next(err);
    }
  };
}

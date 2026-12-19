import { SystemConfigModel } from "../modules/config/config.model.js";
import { ROLE_PERMISSIONS, hasPermissionFromList } from "../config/permissions.config.js";
import { ROLES } from "../config/roles.config.js";

const ROLE_PERMISSION_CONFIG_KEY = "SECURITY_ROLE_PERMISSIONS";
const CACHE_TTL_MS = 60_000;
// Cache theo công ty: "global" = cấu hình chung (companyId null), còn lại = companyId.
const rolePermissionCache = new Map();

const mergeRolePermissions = (base, value) => {
  const merged = { ...base };
  if (!value || typeof value !== "object") return merged;
  for (const [role, perms] of Object.entries(value)) {
    if (Array.isArray(perms)) {
      merged[role] = Array.from(new Set(perms.filter((p) => typeof p === "string")));
    }
  }
  return merged;
};

/**
 * Thứ tự áp dụng: quyền mặc định trong code → bản ghi chung (companyId null,
 * chỉ SUPER_ADMIN sửa) → bản ghi riêng của công ty. ADMIN một công ty chỉ ghi
 * được bản ghi của công ty mình, nên không ảnh hưởng công ty khác.
 */
export const getRolePermissionsMap = async (companyId = null) => {
  const now = Date.now();
  const cacheKey = companyId ? String(companyId) : "global";
  const cached = rolePermissionCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  const defaults = {};
  for (const [role, perms] of Object.entries(ROLE_PERMISSIONS)) {
    defaults[role] = [...perms];
  }

  const globalDoc = await SystemConfigModel.findOne({
    companyId: null,
    key: ROLE_PERMISSION_CONFIG_KEY,
  }).lean();
  let merged = mergeRolePermissions(defaults, globalDoc?.value);

  if (companyId) {
    const companyDoc = await SystemConfigModel.findOne({
      companyId,
      key: ROLE_PERMISSION_CONFIG_KEY,
    }).lean();
    merged = mergeRolePermissions(merged, companyDoc?.value);
  }

  rolePermissionCache.set(cacheKey, { value: merged, expiresAt: now + CACHE_TTL_MS });
  return merged;
};

export const invalidatePermissionCache = () => {
  rolePermissionCache.clear();
};

export const getEffectivePermissionsByRole = async (role, companyId = null) => {
  const rolePerms = await getRolePermissionsMap(companyId);
  return rolePerms[role] ?? [];
};

export const requirePermission = (requiredPermission) => {
  return async (req, res, next) => {
    try {
      const userRole = req.user?.role;
      if (!userRole) {
        return res.status(401).json({ message: "Authentication required" });
      }
      if (userRole === ROLES.SUPER_ADMIN) {
        return next();
      }

      const effectivePermissions = await getEffectivePermissionsByRole(userRole, req.user?.companyId ?? null);
      req.user.permissions = effectivePermissions;

      if (!hasPermissionFromList(effectivePermissions, requiredPermission)) {
        return res.status(403).json({
          message: `Insufficient permission: ${requiredPermission}`,
        });
      }

      next();
    } catch (error) {
      console.error("[permissionMiddleware] Error:", error);
      return res.status(500).json({ message: "Permission check failed" });
    }
  };
};

export const requireAnyPermission = (requiredPermissions = []) => {
  return async (req, res, next) => {
    try {
      const userRole = req.user?.role;
      if (!userRole) {
        return res.status(401).json({ message: "Authentication required" });
      }
      if (userRole === ROLES.SUPER_ADMIN) {
        return next();
      }

      const effectivePermissions = await getEffectivePermissionsByRole(userRole, req.user?.companyId ?? null);
      req.user.permissions = effectivePermissions;

      const hasAny = requiredPermissions.some((permission) =>
        hasPermissionFromList(effectivePermissions, permission)
      );
      if (!hasAny) {
        return res.status(403).json({
          message: `Insufficient permissions. Need one of: ${requiredPermissions.join(", ")}`,
        });
      }

      next();
    } catch (error) {
      console.error("[permissionMiddleware] Error:", error);
      return res.status(500).json({ message: "Permission check failed" });
    }
  };
};


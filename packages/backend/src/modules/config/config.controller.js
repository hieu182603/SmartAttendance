import {
  upsertConfigSchema as upsertSchema,
  updateConfigSchema as updateSchema,
  CONFIG_CATEGORIES as VALID_CATEGORIES,
} from "@smartattendance/shared";
import { SystemConfigModel } from "./config.model.js";
import { invalidateConfigCache } from "./config.service.js";

const isSuperAdmin = (req) => req.user?.role === "SUPER_ADMIN";

const canEdit = (config, role) => {
  if (role === "SUPER_ADMIN") return true;
  if (!Array.isArray(config.editableBy) || config.editableBy.length === 0) {
    return role === "ADMIN";
  }
  return config.editableBy.includes(role);
};

/**
 * Cấu hình có hai tầng: bản chung (companyId null) chỉ SUPER_ADMIN được ghi,
 * và bản ghi đè của từng công ty. Người dùng khác chỉ đọc bản chung và ghi
 * bản ghi đè của công ty mình, nên thay đổi không lan sang công ty khác.
 * Trả về null khi người gọi không phải SUPER_ADMIN và không thuộc công ty nào.
 */
const resolveScope = (req) => {
  if (isSuperAdmin(req)) return { global: true, companyId: null };
  const companyId = req.user?.companyId ?? null;
  if (!companyId) return null;
  return { global: false, companyId };
};

const noCompanyResponse = (res) =>
  res.status(403).json({ message: "Tài khoản không thuộc công ty nào" });

export const listConfigs = async (req, res) => {
  try {
    const { category } = req.query;
    const filter = {};
    if (category) {
      if (!VALID_CATEGORIES.includes(String(category))) {
        return res.status(400).json({ message: "category không hợp lệ" });
      }
      filter.category = category;
    }
    const scope = resolveScope(req);
    if (!scope) return noCompanyResponse(res);
    if (!scope.global) {
      filter.companyId = { $in: [null, scope.companyId] };
    }
    const items = await SystemConfigModel.find(filter)
      .sort({ category: 1, key: 1 })
      .lean();

    if (scope.global) return res.json({ data: items });

    // Bản của công ty thay cho bản chung cùng key.
    const byKey = new Map();
    for (const item of items) {
      const existing = byKey.get(item.key);
      if (!existing || item.companyId) byKey.set(item.key, item);
    }
    return res.json({ data: Array.from(byKey.values()) });
  } catch (error) {
    console.error("[config] list error", error);
    return res.status(500).json({ message: "Không lấy được cấu hình" });
  }
};

const findScopedConfig = async (key, scope) => {
  if (scope.global) {
    return { own: await SystemConfigModel.findOne({ companyId: null, key }), template: null };
  }
  const own = await SystemConfigModel.findOne({ companyId: scope.companyId, key });
  const template = own ? null : await SystemConfigModel.findOne({ companyId: null, key });
  return { own, template };
};

export const getConfigByKey = async (req, res) => {
  try {
    const key = String(req.params.key || "").toUpperCase();
    const scope = resolveScope(req);
    if (!scope) return noCompanyResponse(res);
    const { own, template } = await findScopedConfig(key, scope);
    const item = own || template;
    if (!item) return res.status(404).json({ message: "Không tìm thấy cấu hình" });
    return res.json({ data: item.toObject ? item.toObject() : item });
  } catch (error) {
    console.error("[config] get error", error);
    return res.status(500).json({ message: "Không lấy được cấu hình" });
  }
};

export const createConfig = async (req, res) => {
  try {
    const parse = upsertSchema.safeParse(req.body);
    if (!parse.success) {
      return res.status(400).json({ message: "Dữ liệu không hợp lệ", errors: parse.error.flatten() });
    }
    const scope = resolveScope(req);
    if (!scope) return noCompanyResponse(res);
    const data = { ...parse.data };
    // Chỉ SUPER_ADMIN được đặt ai có quyền sửa.
    if (!scope.global) delete data.editableBy;

    const key = data.key.toUpperCase();
    const existed = await SystemConfigModel.findOne({ companyId: scope.companyId, key });
    if (existed) {
      return res.status(409).json({ message: "Key đã tồn tại" });
    }
    const created = await SystemConfigModel.create({
      ...data,
      key,
      companyId: scope.companyId,
      updatedBy: req.user?.userId,
    });
    invalidateConfigCache();
    return res.status(201).json({ data: created });
  } catch (error) {
    console.error("[config] create error", error);
    return res.status(500).json({ message: "Không tạo được cấu hình" });
  }
};

export const updateConfig = async (req, res) => {
  try {
    const key = String(req.params.key || "").toUpperCase();
    const parse = updateSchema.safeParse(req.body);
    if (!parse.success) {
      return res.status(400).json({ message: "Dữ liệu không hợp lệ", errors: parse.error.flatten() });
    }
    const scope = resolveScope(req);
    if (!scope) return noCompanyResponse(res);

    const { own, template } = await findScopedConfig(key, scope);
    const reference = own || template;
    if (!reference) return res.status(404).json({ message: "Không tìm thấy cấu hình" });

    if (!canEdit(reference, req.user?.role)) {
      return res.status(403).json({ message: "Không có quyền chỉnh sửa cấu hình này" });
    }

    // Công ty chưa có bản riêng: tạo bản ghi đè từ bản chung, không sửa bản chung.
    const target =
      own ||
      new SystemConfigModel({
        companyId: scope.companyId,
        key,
        category: template.category,
        description: template.description,
        editableBy: template.editableBy,
      });

    target.value = parse.data.value;
    target.markModified("value");
    if (parse.data.category !== undefined) target.category = parse.data.category;
    if (parse.data.description !== undefined) target.description = parse.data.description;
    if (parse.data.editableBy !== undefined && scope.global) target.editableBy = parse.data.editableBy;
    target.updatedBy = req.user?.userId;
    await target.save();
    invalidateConfigCache();
    return res.json({ data: target });
  } catch (error) {
    console.error("[config] update error", error);
    return res.status(500).json({ message: "Không cập nhật được cấu hình" });
  }
};

export const deleteConfig = async (req, res) => {
  try {
    const key = String(req.params.key || "").toUpperCase();
    const scope = resolveScope(req);
    if (!scope) return noCompanyResponse(res);

    const { own, template } = await findScopedConfig(key, scope);
    if (!own) {
      if (template) {
        return res.status(403).json({ message: "Không có quyền xoá cấu hình chung" });
      }
      return res.status(404).json({ message: "Không tìm thấy cấu hình" });
    }
    if (!canEdit(own, req.user?.role)) {
      return res.status(403).json({ message: "Không có quyền xoá cấu hình này" });
    }
    await own.deleteOne();
    invalidateConfigCache();
    return res.json({ success: true });
  } catch (error) {
    console.error("[config] delete error", error);
    return res.status(500).json({ message: "Không xoá được cấu hình" });
  }
};

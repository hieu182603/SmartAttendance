import {
  SHIFT_CONFIG,
  ATTENDANCE_CONFIG,
  APP_CONFIG,
  FACE_RECOGNITION_CONFIG,
} from "../../config/app.config.js";
import { getGeofenceRadiusAsync } from "../config/config.service.js";
import { getVNDateOnly, getVNDayOfWeek, toVNDateKey } from "../../utils/vnDate.util.js";
import { EmployeeScheduleModel } from "../schedule/schedule.model.js";
import { AttendanceModel } from "./attendance.model.js";
import { BranchModel } from "../branches/branch.model.js";
import { UserModel } from "../users/user.model.js";
import { ShiftModel } from "../shifts/shift.model.js";
import { RequestModel } from "../requests/request.model.js";
import {
  FaceService,
  SpoofDetectedError,
  FaceVerificationFailedError,
} from "../face/face.service.js";
import { uploadToCloudinary } from "../../config/cloudinary.js";
import {
  emitAttendanceUpdate,
  emitAttendanceUpdateToAdmins,
} from "../../config/socket.js";
import { cacheAside } from "../../config/redis.js";

/* global Intl */

// Singleton FaceService instance (avoid re-creating per request)
let _faceServiceInstance = null;
const getFaceService = () => {
  if (!_faceServiceInstance) {
    _faceServiceInstance = new FaceService();
  }
  return _faceServiceInstance;
};

// ============================================================================
// CONSTANTS
// ============================================================================
const EARTH_RADIUS_M = 6371e3;
const MAX_DISTANCE = 100;

/**
 * Kiểm tra nhân viên có được phép chấm công từ xa (remote) không.
 * Dùng Redis cache 5 phút để tránh query DB mỗi lần check-in/out.
 * @param {string} userId - User ID
 * @returns {Promise<boolean>}
 */
export const isUserRemote = async (userId) => {
  try {
    const isRemote = await cacheAside(
      `user_remote:${userId}`,
      300,
      () =>
        UserModel.findById(userId)
          .select("isRemote")
          .lean()
          .then((u) => !!u?.isRemote)
    );
    return !!isRemote;
  } catch (error) {
    // Nếu lỗi khi kiểm tra, mặc định không phải remote (an toàn: vẫn áp geofence)
    return false;
  }
};

// ============================================================================
// LOCATION UTILITIES
// ============================================================================

/**
 * Tính khoảng cách giữa 2 điểm GPS (Haversine formula)
 * @param {number} lat1 - Vĩ độ điểm 1
 * @param {number} lon1 - Kinh độ điểm 1
 * @param {number} lat2 - Vĩ độ điểm 2
 * @param {number} lon2 - Kinh độ điểm 2
 * @returns {number} Khoảng cách tính bằng mét
 */
export const calculateDistance = (lat1, lon1, lat2, lon2) => {
  const toRad = (value) => (value * Math.PI) / 180;
  const φ1 = toRad(lat1);
  const φ2 = toRad(lat2);
  const Δφ = toRad(lat2 - lat1);
  const Δλ = toRad(lon2 - lon1);

  const a =
    Math.sin(Δφ / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return EARTH_RADIUS_M * c;
};

/**
 * Tìm chi nhánh gần nhất từ danh sách branches
 * @param {Array} branches - Danh sách branches
 * @param {number} latitude - Vĩ độ hiện tại
 * @param {number} longitude - Kinh độ hiện tại
 * @returns {Object|null} { branch, distance } hoặc null
 */
export const findNearestBranch = (branches, latitude, longitude) => {
  if (!branches || branches.length === 0) return null;

  let nearest = branches[0];
  let minDistance = calculateDistance(
    latitude,
    longitude,
    nearest.latitude,
    nearest.longitude
  );

  for (const branch of branches) {
    const distance = calculateDistance(
      latitude,
      longitude,
      branch.latitude,
      branch.longitude
    );
    if (distance < minDistance) {
      minDistance = distance;
      nearest = branch;
    }
  }

  return { branch: nearest, distance: Math.round(minDistance) };
};

/**
 * Kiểm tra vị trí có hợp lệ để chấm công không
 * @param {Object} nearestBranch - Kết quả từ findNearestBranch
 * @returns {boolean}
 */
export const isValidLocation = (nearestBranch) => {
  return nearestBranch && nearestBranch.distance <= MAX_DISTANCE;
};

/**
 * Validate và tìm branch hợp lệ cho check-in/check-out
 * @param {number} latitude - Vĩ độ
 * @param {number} longitude - Kinh độ
 * @returns {Promise<Object>} { valid, branch, distance, message }
 */
export const validateAndFindBranch = async (latitude, longitude) => {
  const locationValidation = validateLocation(latitude, longitude);
  if (!locationValidation.valid) {
    return {
      valid: false,
      branch: null,
      distance: null,
      message: locationValidation.message,
    };
  }

  // Tìm tất cả branch active — cached 5 phút.
  // Branch metadata rarely changes; if an admin edits, stale cache is tolerable
  // since the worst case is one check-in decided on 5-minute-old coordinates.
  const branches = await cacheAside(
    "branches:active",
    300,
    () => BranchModel.find({ status: "active" }).lean()
  );

  // Kiểm tra nếu không có branch nào active
  if (!branches || branches.length === 0) {
    return {
      valid: false,
      branch: null,
      distance: null,
      message: "Hệ thống chưa được cấu hình chi nhánh. Vui lòng liên hệ Admin.",
    };
  }

  const nearest = findNearestBranch(branches, latitude, longitude);

  const maxDistance = await getGeofenceRadiusAsync();
  if (!nearest || nearest.distance > maxDistance) {
    return {
      valid: false,
      branch: null,
      distance: nearest?.distance || null,
      message: `Bạn không ở trong khu vực cho phép chấm công. Vui lòng đến văn phòng và kết nối WiFi của công ty để chấm công.`,
    };
  }

  return {
    valid: true,
    branch: nearest.branch,
    distance: nearest.distance,
    message: null,
  };
};

// ============================================================================
// DATE & TIME UTILITIES
// ============================================================================

/**
 * Lấy giờ và phút theo configured timezone từ một Date object
 * @param {Date} date - Date object (có thể ở bất kỳ timezone nào)
 * @returns {Object} { hour, minute } - Giờ và phút theo configured timezone
 */
export const getTimeInGMT7 = (date) => {
  const dateInGMT7 = new Date(
    date.toLocaleString("en-US", {
      timeZone: APP_CONFIG.TIMEZONE,
    })
  );

  return {
    hour: dateInGMT7.getHours(),
    minute: dateInGMT7.getMinutes(),
  };
};

/**
 * Format ngày thành label (DD/MM/YYYY)
 * @param {Date} date - Ngày cần format
 * @returns {string}
 */
export const formatDateLabel = (date) => {
  const d = new Date(date);
  // Sử dụng toLocaleString với configured timezone
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Ho_Chi_Minh",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).formatToParts(d);

  const day = parts.find((p) => p.type === "day")?.value || "01";
  const month = parts.find((p) => p.type === "month")?.value || "01";
  const year = parts.find((p) => p.type === "year")?.value || "2024";

  return `${day}/${month}/${year}`;
};

/**
 * Format thời gian thành HH:MM (theo GMT+7 - Việt Nam)
 * @param {Date|string} value - Thời gian cần format
 * @returns {string}
 */
export const formatTime = (value) => {
  if (!value) return "-";
  const d = new Date(value);
  // Sử dụng toLocaleTimeString với configured timezone để đảm bảo thời gian chính xác
  const timeString = d.toLocaleTimeString("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return timeString;
};

/**
 * Format giờ làm việc thành "Xh Ym"
 * @param {number} hours - Số giờ làm việc
 * @returns {string}
 */
export const formatWorkHours = (hours) => {
  if (!hours && hours !== 0) return "-";
  const whole = Math.floor(hours);
  const minutes = Math.round((hours - whole) * 60);
  return `${whole}h ${minutes}m`;
};

/**
 * Áp dụng thời gian vào một ngày cụ thể (GMT+7 timezone)
 * @param {Date} baseDate - Ngày cơ sở
 * @param {string} timeString - Chuỗi thời gian (HH:MM)
 * @returns {Date|null}
 */
export const applyTimeToDate = (baseDate, timeString) => {
  if (!timeString || typeof timeString !== "string") return null;
  const [hourStr, minuteStr] = timeString.split(":");
  const hour = Number(hourStr);
  const minute = Number(minuteStr);
  if (Number.isNaN(hour) || Number.isNaN(minute)) return null;

  // Validate hour and minute ranges
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;

  // Get the date in configured timezone
  const baseDateStr = baseDate.toLocaleString("en-US", {
    timeZone: APP_CONFIG.TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

  // Parse to get year, month, day
  const [month, day, year] = baseDateStr.split("/");

  // Create date at specified time in GMT+7 (convert to UTC by subtracting 7 hours)
  const result = new Date(
    Date.UTC(
      parseInt(year),
      parseInt(month) - 1,
      parseInt(day),
      hour - 7, // Convert GMT+7 to UTC
      minute,
      0,
      0
    )
  );

  return result;
};

/**
 * Tạo date query cho MongoDB
 * @param {string|Date} from - Ngày bắt đầu
 * @param {string|Date} to - Ngày kết thúc
 * @returns {Object} MongoDB date query
 */
export const buildDateQuery = (from, to) => {
  const query = {};
  if (from || to) {
    query.date = {};
    if (from) {
      const fromDate = new Date(from + "T00:00:00.000Z");
      query.date.$gte = fromDate;
    }
    if (to) {
      const toDate = new Date(to + "T23:59:59.999Z");
      query.date.$lte = toDate;
    }
  }
  return query;
};

/**
 * Tạo date range cho một ngày cụ thể
 * @param {Date|string} date - Ngày cần tạo range
 * @returns {Object} { start, end }
 */
export const getDateRange = (date) => {
  // Cùng quy ước với trường `date` đã lưu: 00:00 UTC của ngày lịch VN.
  const targetDate = toVNDateKey(date ? date : new Date());
  const nextDay = new Date(targetDate.getTime() + 24 * 60 * 60 * 1000);
  return { start: targetDate, end: nextDay };
};

/**
 * Lấy date only (không có time)
 * @param {Date} date - Ngày cần convert
 * @returns {Date}
 */
export const getDateOnly = (date = new Date()) => getVNDateOnly(date);

// ============================================================================
// STATUS UTILITIES
// ============================================================================

/**
 * Xác định trạng thái chấm công (phục vụ hiển thị)
 * @param {Object} doc - Document attendance
 * @returns {string} Status: 'ontime' | 'late' | 'absent' | 'overtime' | 'weekend' | 'on_leave'
 *
 * Lưu ý:
 * - Không dùng status = 'weekend' để che đi việc vắng mặt cuối tuần nữa.
 * - UI lịch sẽ tự phân biệt ngày cuối tuần dựa trên dayOfWeek,
 *   còn payroll dùng dayOfWeek để phân loại OT weekday/weekend.
 */
export const deriveStatus = (doc) => {
  const dow = new Date(doc.date).getDay();

  // Trạng thái nghỉ phép đã được duyệt
  if (doc.status === "on_leave") return "on_leave";

  // Không có check-in/check-out → vắng
  if (!doc.checkIn && !doc.checkOut) {
    return "absent";
  }

  // Nếu có đơn Tăng ca được duyệt thì hiển thị overtime (nếu thực sự có làm lố giờ)
  if (doc.isOvertimeApproved) {
    if (doc.workHours !== undefined && doc.workHours !== null) {
      if (doc.workHours > 8) return "overtime";
    } else {
      return "overtime";
    }
  }

  // Đi muộn (luôn được ưu tiên đánh dấu nếu trễ giờ ca cố định)
  if (doc.status === "late") return "late";

  // Mặc định: đi làm đúng giờ (hoặc làm bù flexible)
  // LƯU Ý: Đã bỏ tự động gán "overtime" khi workHours > 8
  return "ontime";
};

// ============================================================================
// SCHEDULE UTILITIES
// ============================================================================

/**
 * Lấy schedule của nhân viên trong ngày (với populate shift)
 * @param {string} userId - ID nhân viên
 * @param {Date} date - Ngày cần lấy schedule
 * @returns {Promise<Object|null>}
 */
export const getUserSchedule = async (userId, date) => {
  try {
    const dateKey = date instanceof Date
      ? date.toISOString().slice(0, 10)
      : String(date);
    return await cacheAside(
      `schedule:${userId}:${dateKey}`,
      60, // 1 minute — short TTL so shift changes propagate quickly.
      () => EmployeeScheduleModel.findOne({ userId, date })
        .populate("shiftId")
        .lean()
    );
  } catch (error) {
    return null;
  }
};

/**
 * Lấy thông tin shift từ schedule hoặc tìm shift mặc định trong DB
 * @param {Object} schedule - Schedule object
 * @returns {Promise<Object>} Shift info
 */
export const getShiftInfo = async (schedule) => {
  try {
    // Nếu schedule có shiftId đã được populate
    if (schedule?.shiftId && typeof schedule.shiftId === "object") {
      return {
        startTime: schedule.shiftId.startTime,
        endTime: schedule.shiftId.endTime,
        breakDuration: schedule.shiftId.breakDuration || 0,
        shiftName: schedule.shiftId.name,
        isFlexible: schedule.shiftId.isFlexible || false,
      };
    }

    // Nếu schedule có shiftId nhưng chưa populate
    if (schedule?.shiftId) {
      const shift = await ShiftModel.findById(schedule.shiftId).lean();
      if (shift) {
        return {
          startTime: shift.startTime,
          endTime: shift.endTime,
          breakDuration: shift.breakDuration || 0,
          shiftName: shift.name,
          isFlexible: shift.isFlexible || false,
        };
      }
    }

    // Nếu schedule có startTime và endTime trực tiếp
    if (schedule?.startTime && schedule?.endTime) {
      return {
        startTime: schedule.startTime,
        endTime: schedule.endTime,
        breakDuration: 0,
        shiftName: schedule.shiftName || "Ca làm việc",
        isFlexible: false,
      };
    }

    // Tìm shift mặc định trong DB
    let defaultShift = await ShiftModel.findOne({
      isActive: true,
      name: { $regex: /full time|hành chính/i },
    }).lean();

    if (!defaultShift) {
      defaultShift = await ShiftModel.findOne({ isActive: true })
        .sort({ createdAt: 1 })
        .lean();
    }

    if (defaultShift) {
      return {
        startTime: defaultShift.startTime,
        endTime: defaultShift.endTime,
        breakDuration: defaultShift.breakDuration || 0,
        shiftName: defaultShift.name,
        isFlexible: defaultShift.isFlexible || false,
      };
    }

    // Fallback về config mặc định
    return {
      startTime: SHIFT_CONFIG.DEFAULT_START_TIME,
      endTime: SHIFT_CONFIG.DEFAULT_END_TIME,
      breakDuration: SHIFT_CONFIG.DEFAULT_BREAK_DURATION,
      shiftName: SHIFT_CONFIG.DEFAULT_SHIFT_NAME,
      isFlexible: false,
    };
  } catch (error) {
    return {
      startTime: SHIFT_CONFIG.DEFAULT_START_TIME,
      endTime: SHIFT_CONFIG.DEFAULT_END_TIME,
      breakDuration: SHIFT_CONFIG.DEFAULT_BREAK_DURATION,
      shiftName: SHIFT_CONFIG.DEFAULT_SHIFT_NAME,
      isFlexible: false,
    };
  }
};

/**
 * Kiểm tra đi muộn dựa trên shift info
 * @param {Date} checkInTime - Thời gian check-in
 * @param {Object} shiftInfo - Thông tin shift
 * @returns {boolean}
 */
export const checkLateStatus = (checkInTime, shiftInfo) => {
  const LATE_TOLERANCE_MINUTES = SHIFT_CONFIG.LATE_TOLERANCE_MINUTES;

  if (shiftInfo?.isFlexible) {
    return false;
  }

  const startTime = shiftInfo?.startTime || SHIFT_CONFIG.DEFAULT_START_TIME;
  const [startHour, startMinute] = startTime.split(":").map(Number);

  // Lấy giờ/phút của checkInTime theo GMT+7
  const { hour: checkInHour, minute: checkInMinute } =
    getTimeInGMT7(checkInTime);
  const checkInTimeInMinutes = checkInHour * 60 + checkInMinute;

  // Tính thời gian muộn (startTime + tolerance) theo phút
  const lateTimeInMinutes =
    startHour * 60 + startMinute + LATE_TOLERANCE_MINUTES;

  // So sánh: nếu checkInTime > lateTime thì đi muộn
  return checkInTimeInMinutes > lateTimeInMinutes;
};

/**
 * Kiểm tra về sớm/overtime dựa trên shift info
 * @param {Date} checkOutTime - Thời gian check-out
 * @param {Object} shiftInfo - Thông tin shift
 * @returns {Object} { isEarlyLeave, isOvertime, minutesEarly, minutesOvertime }
 */
export const checkEarlyLeaveOrOvertime = (checkOutTime, shiftInfo) => {
  const EARLY_TOLERANCE_MINUTES = SHIFT_CONFIG.EARLY_LEAVE_TOLERANCE_MINUTES;
  const OVERTIME_THRESHOLD_MINUTES = SHIFT_CONFIG.OVERTIME_THRESHOLD_MINUTES;

  if (shiftInfo?.isFlexible) {
    return {
      isEarlyLeave: false,
      isOvertime: false,
      minutesEarly: 0,
      minutesOvertime: 0,
    };
  }

  const endTime = shiftInfo?.endTime || SHIFT_CONFIG.DEFAULT_END_TIME;
  const [endHour, endMinute] = endTime.split(":").map(Number);

  // Lấy giờ/phút của checkOutTime theo GMT+7
  const { hour: checkOutHour, minute: checkOutMinute } =
    getTimeInGMT7(checkOutTime);
  const checkOutTimeInMinutes = checkOutHour * 60 + checkOutMinute;

  // Tính các mốc thời gian theo phút
  const shiftEndTimeInMinutes = endHour * 60 + endMinute;
  const earliestLeaveTimeInMinutes =
    shiftEndTimeInMinutes - EARLY_TOLERANCE_MINUTES;

  // Tính số phút về sớm
  const minutesEarly =
    checkOutTimeInMinutes < earliestLeaveTimeInMinutes
      ? earliestLeaveTimeInMinutes - checkOutTimeInMinutes
      : 0;

  // Tính số phút tăng ca
  const minutesOvertime =
    checkOutTimeInMinutes > shiftEndTimeInMinutes
      ? checkOutTimeInMinutes - shiftEndTimeInMinutes
      : 0;

  return {
    isEarlyLeave: minutesEarly > 0,
    isOvertime: minutesOvertime >= OVERTIME_THRESHOLD_MINUTES,
    minutesEarly,
    minutesOvertime,
  };
};

/**
 * Kiểm tra có thể check-in sớm không
 * @param {Date} currentTime - Thời gian hiện tại
 * @param {Object} shiftInfo - Thông tin shift
 * @returns {Object} { canCheckIn, earliestTime, message }
 */
export const canCheckInEarly = (currentTime, shiftInfo) => {
  if (shiftInfo?.isFlexible) {
    return { canCheckIn: true, earliestTime: null, message: null };
  }

  const EARLY_CHECKIN_MINUTES = SHIFT_CONFIG.EARLY_CHECKIN_MINUTES;
  const startTime = shiftInfo?.startTime || SHIFT_CONFIG.DEFAULT_START_TIME;
  const [startHour, startMinute] = startTime.split(":").map(Number);

  // Sử dụng GMT+7 để so sánh (tránh lỗi timezone khi deploy)
  const { hour: currentHour, minute: currentMinute } =
    getTimeInGMT7(currentTime);
  const currentTimeInMinutes = currentHour * 60 + currentMinute;

  const workStartInMinutes = startHour * 60 + startMinute;
  const earliestCheckInTime = workStartInMinutes - EARLY_CHECKIN_MINUTES;

  if (currentTimeInMinutes < earliestCheckInTime) {
    const earliestHour = Math.floor(earliestCheckInTime / 60);
    const earliestMin = earliestCheckInTime % 60;
    return {
      canCheckIn: false,
      earliestTime: `${earliestHour}:${earliestMin
        .toString()
        .padStart(2, "0")}`,
      message: `Chưa đến giờ chấm công (${shiftInfo.shiftName
        }). Vui lòng chấm công sau ${earliestHour}:${earliestMin
          .toString()
          .padStart(2, "0")}.`,
    };
  }

  return { canCheckIn: true, earliestTime: null, message: null };
};

/**
 * Kiểm tra ca làm việc đã kết thúc chưa (không cho phép check-in sau khi ca hết)
 * @param {Date} currentTime - Thời gian hiện tại
 * @param {Object} shiftInfo - Thông tin shift
 * @returns {Object} { expired, endTime, message }
 */
export const isShiftAlreadyEnded = (currentTime, shiftInfo) => {
  if (shiftInfo?.isFlexible) {
    return { expired: false, endTime: null, message: null };
  }

  const CUTOFF_MINUTES = SHIFT_CONFIG.LATE_CHECKIN_CUTOFF_MINUTES;
  const endTime = shiftInfo?.endTime || SHIFT_CONFIG.DEFAULT_END_TIME;
  const [endHour, endMinute] = endTime.split(":").map(Number);

  const { hour: currentHour, minute: currentMinute } = getTimeInGMT7(currentTime);
  const currentTimeInMinutes = currentHour * 60 + currentMinute;
  const shiftEndInMinutes = endHour * 60 + endMinute;

  // Ca được coi là đã hết nếu giờ hiện tại vượt quá endTime + cutoff
  if (currentTimeInMinutes > shiftEndInMinutes + CUTOFF_MINUTES) {
    return {
      expired: true,
      endTime,
      message: `Ca làm việc (${shiftInfo.shiftName}) đã kết thúc lúc ${endTime}. Không thể chấm công vào ca này nữa.`,
    };
  }

  return { expired: false, endTime: null, message: null };
};

// ============================================================================
// PHOTO UTILITIES
// ============================================================================

/**
 * Upload photo và trả về URL hoặc error message
 * @param {Buffer} photoBuffer - Buffer của ảnh
 * @param {string} folder - Thư mục trên Cloudinary
 * @returns {Promise<Object>} { success, url, error }
 */
export const uploadPhoto = async (photoBuffer, folder = "attendance") => {
  try {
    const result = await uploadToCloudinary(photoBuffer, folder);
    return { success: true, url: result.url, error: null };
  } catch (error) {
    return { success: false, url: null, error: error.message };
  }
};

/**
 * Thêm photo URL vào notes
 * @param {string} existingNotes - Notes hiện tại
 * @param {string} photoUrl - URL của ảnh
 * @param {string} type - 'checkin' | 'checkout'
 * @returns {string}
 */
export const addPhotoToNotes = (existingNotes, photoUrl, type = "checkin") => {
  const photoTag =
    type === "checkin" ? `[Ảnh: ${photoUrl}]` : `[Ảnh check-out: ${photoUrl}]`;
  return existingNotes ? `${existingNotes}\n${photoTag}` : photoTag;
};

// ============================================================================
// RESPONSE BUILDERS
// ============================================================================

/**
 * Resolve work credit for old records that don't have it saved properly
 * @param {Object} doc - Attendance document
 * @returns {number}
 */
export const resolveWorkCredit = (doc) => {
  let baseCredit = 0;

  if (typeof doc.workCredit === "number" && doc.workCredit > 0) {
    baseCredit = doc.workCredit; // Số công thực tế đã tính (tối đa 1.0)
  } else if (doc.workHours && doc.workHours > 0) {
    // Fallback cho bản ghi cũ
    if (doc.workHours >= 8) baseCredit = 1.0;
    else if (doc.workHours >= 4) baseCredit = 0.5;
  }
  
  // Tránh ghi đè nếu bản ghi đang chờ duyệt hoặc bị từ chối
  if (doc.approvalStatus === "PENDING" || doc.approvalStatus === "REJECTED") {
    return 0;
  }

  // Cộng thêm OT nếu đã được duyệt
  if (doc.isOvertimeApproved && doc.overtimeHours > 0) {
    let effectiveOvertime = doc.overtimeHours;
    
    // Nếu đã có giờ làm việc thực tế, giới hạn OT bằng số giờ làm dôi ra (vượt 8 tiếng)
    if (doc.workHours !== undefined && doc.workHours !== null) {
      const actualExtraHours = Math.max(0, doc.workHours - 8);
      effectiveOvertime = Math.min(doc.overtimeHours, actualExtraHours);
    }
    
    // 1 tiếng OT = 1/8 công
    const otCredit = effectiveOvertime / 8;
    return baseCredit + (Math.round(otCredit * 100) / 100);
  }

  return baseCredit;
};

/**
 * Build attendance record response
 * @param {Object} doc - Attendance document
 * @returns {Object|null}
 */
export const buildAttendanceRecordResponse = (doc) => {
  if (!doc) return null;
  const populatedUser =
    doc.userId && typeof doc.userId === "object" ? doc.userId : null;
  const name = populatedUser?.name || "N/A";
  const departmentValue =
    populatedUser?.department && typeof populatedUser.department === "object"
      ? populatedUser.department.name || "N/A"
      : populatedUser?.department || "N/A";

  return {
    id: doc._id.toString(),
    userId: populatedUser?._id?.toString() || doc.userId?.toString(),
    name,
    role: populatedUser?.role || "N/A",
    email: populatedUser?.email || "N/A",
    department: departmentValue,
    date: formatDateLabel(doc.date),
    checkIn: formatTime(doc.checkIn),
    checkOut: formatTime(doc.checkOut),
    hours: formatWorkHours(doc.workHours),
    workCredit: resolveWorkCredit(doc),
    status: deriveStatus(doc),
    location: doc.locationId?.name || "-",
    notes: doc.notes || "",
    earlyCheckoutReason: doc.earlyCheckoutReason || null,
    approvalStatus: doc.approvalStatus || null,
    isRemote: doc.isRemote || false,
    approvedBy: doc.approvedBy?.name || doc.approvedBy || null,
    approvedAt: doc.approvedAt ? formatTime(doc.approvedAt) : null,
    checkInLatitude: doc.checkInLatitude || null,
    checkInLongitude: doc.checkInLongitude || null,
    checkOutLatitude: doc.checkOutLatitude || null,
    checkOutLongitude: doc.checkOutLongitude || null,
  };
};

/**
 * Format department từ user object
 * @param {Object|string} department - Department object hoặc string
 * @returns {string}
 */
export const formatDepartment = (department) => {
  if (!department) return "N/A";
  if (typeof department === "object" && department.name) {
    return department.name;
  }
  return department.toString();
};

// ============================================================================
// VALIDATION UTILITIES
// ============================================================================

/**
 * Validate location coordinates
 * @param {number} latitude - Vĩ độ
 * @param {number} longitude - Kinh độ
 * @returns {Object} { valid, message }
 */
export const validateLocation = (latitude, longitude) => {
  if (latitude === undefined || longitude === undefined) {
    return {
      valid: false,
      message: "Vui lòng cung cấp vị trí (latitude và longitude)",
    };
  }

  if (
    typeof latitude !== "number" ||
    typeof longitude !== "number" ||
    Number.isNaN(latitude) ||
    Number.isNaN(longitude)
  ) {
    return { valid: false, message: "Vị trí không hợp lệ" };
  }

  return { valid: true, message: null };
};

/**
 * Validate GPS accuracy
 * @param {number} accuracy - Độ chính xác GPS (mét)
 * @returns {Object} { valid, message }
 */
export const validateGPSAccuracy = (accuracy) => {
  if (accuracy && Number(accuracy) > ATTENDANCE_CONFIG.GPS_ACCURACY_THRESHOLD) {
    return {
      valid: false,
      message: "Vị trí không chính xác. Vui lòng bật GPS và thử lại.",
    };
  }
  return { valid: true, message: null };
};

/**
 * Validate minimum work time for checkout (theo phút)
 * @param {number} hoursWorked - Số giờ đã làm việc
 * @param {Object} shiftInfo - Thông tin shift
 * @returns {Object} { valid, minRequiredMinutes, remainingMinutes, message, requiresReason }
 */
export const validateWorkHours = (hoursWorked, shiftInfo) => {
  const MIN_WORK_MINUTES = ATTENDANCE_CONFIG.MIN_WORK_MINUTES; // 30 phút
  const minutesWorked = hoursWorked * 60;

  if (minutesWorked < MIN_WORK_MINUTES) {
    const remainingMinutes = MIN_WORK_MINUTES - minutesWorked;
    const roundedRemaining = Math.ceil(remainingMinutes);
    const timeStr =
      roundedRemaining >= 60
        ? `${Math.floor(roundedRemaining / 60)} giờ ${roundedRemaining % 60} phút`
        : `${roundedRemaining} phút`;

    return {
      valid: false,
      minRequiredMinutes: MIN_WORK_MINUTES,
      remainingMinutes: Math.ceil(remainingMinutes),
      message: `Bạn cần làm việc ít nhất ${MIN_WORK_MINUTES} phút (${shiftInfo.shiftName}). Vui lòng chờ thêm ${timeStr} nữa.`,
      requiresReason: true, // Yêu cầu lý do nếu muốn check-out sớm
    };
  }

  return {
    valid: true,
    minRequiredMinutes: MIN_WORK_MINUTES,
    remainingMinutes: 0,
    message: null,
    requiresReason: false,
  };
};

/**
 * Calculate work credit (tính công) theo bậc
 * @param {number} hoursWorked - Số giờ đã làm việc
 * @param {Object} shiftInfo - Thông tin shift
 * @returns {Object} { credit, error }
 */
export const calculateWorkCredit = (hoursWorked, shiftInfo) => {
  const minutesWorked = hoursWorked * 60;

  // Ca part-time / flexible (làm bù)
  if (shiftInfo.isFlexible) {
    if (minutesWorked < ATTENDANCE_CONFIG.MIN_WORK_MINUTES) {
      return {
        credit: 0,
        error: `Cần làm ít nhất ${ATTENDANCE_CONFIG.MIN_WORK_MINUTES} phút để check-out.`,
      };
    }
    // Đối với flexible shift, số công = giờ làm / 8 (tối đa 1.0 cho ngày thường)
    // OT chỉ được cộng vào khi quản lý duyệt đơn Tăng ca (thông qua hàm resolveWorkCredit)
    const rawCredit = hoursWorked / 8;
    return { credit: Math.min(Math.round(rawCredit * 100) / 100, 1.0) };
  }

  // Ca hành chính (8h-17h)
  if (hoursWorked < 4) {
    return { credit: 0 }; // Không tính công
  } else if (hoursWorked < 8) {
    return { credit: 0.5 }; // Nửa công
  } else {
    return { credit: 1.0 }; // Đủ công (tối đa 1.0)
  }
};

// ============================================================================
// ATTENDANCE BUSINESS LOGIC
// ============================================================================

/**
 * Process check-in
 * @param {string} userId - User ID
 * @param {number} latitude - Vĩ độ
 * @param {number} longitude - Kinh độ
 * @param {number} accuracy - Độ chính xác GPS
 * @param {Buffer|null} photoFile - Raw image Buffer (already extracted from Multer
 *   file object by the controller via `req.file.buffer`). Pass directly to
 *   `verifyUserFaceOptimized()` and Cloudinary upload helpers — do NOT access
 *   `.buffer` again as that would yield an ArrayBuffer instead of a Buffer.
 * @returns {Promise<Object>} { success, data, error }
 */
export const processCheckIn = async (
  userId,
  latitude,
  longitude,
  accuracy,
  photoFile
) => {
  try {
    // Validate location
    const locationValidation = validateLocation(latitude, longitude);
    if (!locationValidation.valid) {
      return { success: false, data: null, error: locationValidation.message };
    }

    // Nhân viên remote: bỏ qua geofence nhưng vẫn log GPS coordinates
    const remoteWorker = await isUserRemote(userId);

    // Find valid branch (geofence check — blocking; bỏ qua nếu remote)
    let branchResult = null;
    if (!remoteWorker) {
      branchResult = await validateAndFindBranch(latitude, longitude);
      if (!branchResult.valid) {
        return { success: false, data: null, error: branchResult.message };
      }
    }

    // GPS accuracy: warning only — nếu đã trong geofence thì không block
    const lowGpsAccuracy =
      !!accuracy &&
      Number(accuracy) > ATTENDANCE_CONFIG.GPS_ACCURACY_THRESHOLD;

    const now = new Date();
    const dateOnly = getDateOnly(now);

    // Early duplicate check — must run before time/shift validation so that
    // "already checked in" takes priority over "too early" when re-hitting
    // the endpoint outside of allowed check-in window.
    const existingRecord = await AttendanceModel.findOne({ userId, date: dateOnly })
      .select("_id approvalStatus")
      .lean();
    if (existingRecord) {
      // Nếu bản ghi remote trước đó đã bị từ chối → xóa để cho phép chấm công lại
      if (existingRecord.approvalStatus === "REJECTED") {
        await AttendanceModel.deleteOne({ _id: existingRecord._id });
      } else {
        return {
          success: false,
          data: null,
          error: "Bạn đã chấm công vào hôm nay rồi.",
          code: "ALREADY_CHECKED_IN",
        };
      }
    }

    // ── Face verification (optimized: static imports, single DB query, fast verify) ──
    let faceVerified = false;
    let faceSimilarity = null;
    const shouldAutoVerify = FACE_RECOGNITION_CONFIG.ENABLED && FACE_RECOGNITION_CONFIG.AUTO_VERIFY_WHEN_REGISTERED;
    const requireFaceVerification = ATTENDANCE_CONFIG.REQUIRE_FACE_VERIFICATION;

    if (shouldAutoVerify || requireFaceVerification) {
      try {
        // Load faceData from Redis cache (fall back to MongoDB on miss)
        const faceData = await cacheAside(
          `face_data:${userId}`,
          600,
          () => UserModel.findById(userId).select("faceData").lean().then((u) => u?.faceData ?? null)
        );
        const hasRegisteredFace = faceData?.isRegistered && faceData?.embeddings?.length > 0;

        if (hasRegisteredFace) {
          if (!photoFile) {
            // No photo provided but face is registered
            if (requireFaceVerification) {
              return {
                success: false,
                data: null,
                error: "Yêu cầu cung cấp ảnh để xác thực khuôn mặt. Vui lòng chụp ảnh và thử lại.",
                code: "FACE_VERIFICATION_REQUIRED",
              };
            }
            // Auto-verify mode: no photo → skip face verification, proceed GPS-only
          } else {
            // Photo provided + face registered → verify using optimized method
            // NOTE: photoFile is already a raw Buffer (extracted by controller via req.file.buffer)
            const faceService = getFaceService();
            const result = await faceService.verifyUserFaceOptimized(
              userId,
              photoFile,
              faceData
            );
            faceVerified = result.match;
            faceSimilarity = result.similarity;

            if (faceVerified) {
              console.log(`[attendance] ✅ Khuôn mặt khớp (Độ tương đồng: ${(result.similarity * 100).toFixed(1)}%)`);
            } else {
              console.log(`[attendance] ❌ Khuôn mặt KHÔNG khớp (Độ tương đồng: ${(result.similarity * 100).toFixed(1)}%)`);
            }

            // Passive Anti-Spoofing — always blocking, never config-gated.
            // If AI service flagged the image as spoof, it would already throw
            // SpoofDetectedError; this is a defense-in-depth check in case the
            // field came back in a success payload.
            if (result.antiSpoofing && result.antiSpoofing.is_real === false) {
              return {
                success: false,
                data: null,
                error: `Phát hiện giả mạo khuôn mặt (${result.antiSpoofing.attack_type || "unknown"}). Vui lòng sử dụng khuôn mặt thật.`,
                code: "SPOOF_DETECTED",
              };
            }

            if (!faceVerified) {
              if (requireFaceVerification) {
                return {
                  success: false,
                  data: null,
                  error: `Xác thực khuôn mặt thất bại (Độ tương đồng: ${(result.similarity * 100).toFixed(1)}%). Vui lòng thử lại hoặc liên hệ quản trị viên.`,
                  code: "FACE_VERIFICATION_FAILED",
                  similarity: result.similarity,
                };
              }
              // Auto-verify mode: verification failed → log warning, proceed GPS-only
              console.warn(`[attendance] Face verification failed for user ${userId}, similarity: ${result.similarity}, proceeding with GPS-only`);
            }
          }
        }
      } catch (error) {
        // Anti-spoofing is ALWAYS blocking — regardless of requireFaceVerification config.
        if (error instanceof SpoofDetectedError) {
          return {
            success: false,
            data: null,
            error: `Phát hiện giả mạo khuôn mặt (${error.antiSpoofingData?.attack_type || "unknown"}). Vui lòng sử dụng khuôn mặt thật.`,
            code: "SPOOF_DETECTED",
          };
        }
        if (requireFaceVerification) {
          return {
            success: false,
            data: null,
            error: `Không thể xác thực khuôn mặt: ${error.message}. Vui lòng thử lại.`,
            code: "FACE_VERIFICATION_ERROR",
          };
        }
        // Graceful degradation: proceed with GPS-only
        console.warn(`[attendance] Face verification error, proceeding with GPS-only: ${error.message}`);
      }
    }

    // Thông tin ngày trong tuần (theo giờ VN, không theo giờ server)
    const dayOfWeek = getVNDayOfWeek(now);
    const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;

    // Chặn chấm công nếu hôm nay đang trong thời gian nghỉ đã được duyệt
    try {
      const leaveTypes = [
        "leave",
        "sick",
        "unpaid",
        "compensatory",
        "maternity",
      ];

      const approvedLeave = await RequestModel.findOne({
        userId,
        status: "approved",
        type: { $in: leaveTypes },
        startDate: { $lte: dateOnly },
        endDate: { $gte: dateOnly },
      }).select("_id type startDate endDate");

      if (approvedLeave) {
        return {
          success: false,
          data: null,
          error:
            "Bạn đang trong thời gian nghỉ đã được duyệt, không thể chấm công trong những ngày này.",
          code: "ON_LEAVE",
        };
      }
    } catch (leaveCheckError) {
      // Nếu lỗi khi kiểm tra đơn nghỉ, log nhưng không block chấm công
      // để tránh gây gián đoạn nếu module requests gặp sự cố
      // console.warn("[attendance] leave check failed", leaveCheckError);
    }

    // Lấy schedule trong ngày (dùng cho cả logic cuối tuần & ca làm việc)
    const schedule = await getUserSchedule(userId, dateOnly);

    // Logic cuối tuần:
    // - Nếu có ca cuối tuần (schedule && status !== 'off') → cho phép chấm công, bỏ qua env
    // - Nếu KHÔNG có ca cuối tuần → vẫn tôn trọng env ENABLE_WEEKEND_CHECKIN (mặc định chặn)
    if (isWeekend) {
      const hasWeekendShift = schedule && schedule.status !== "off";
      const weekendEnvEnabled =
        process.env.ENABLE_WEEKEND_CHECKIN === "true";

      if (!hasWeekendShift && !weekendEnvEnabled) {
        const dayName = dayOfWeek === 0 ? "Chủ Nhật" : "Thứ Bảy";
        return {
          success: false,
          data: null,
          error: `Không thể chấm công vào ${dayName}. Hệ thống chỉ cho phép chấm công từ Thứ Hai đến Thứ Sáu hoặc khi có ca làm việc được gán cuối tuần.`,
          code: "WEEKEND_NOT_ALLOWED",
        };
      }
    }

    const shiftInfo = await getShiftInfo(schedule);

    // Check if can check-in early
    if (!shiftInfo.isFlexible) {
      const earlyCheck = canCheckInEarly(now, shiftInfo);
      if (!earlyCheck.canCheckIn) {
        return {
          success: false,
          data: null,
          error: earlyCheck.message,
          code: "TOO_EARLY",
        };
      }

      // Chặn check-in sau khi ca đã kết thúc
      const shiftEndCheck = isShiftAlreadyEnded(now, shiftInfo);
      if (shiftEndCheck.expired) {
        return {
          success: false,
          data: null,
          error: shiftEndCheck.message,
          code: "SHIFT_ALREADY_ENDED",
        };
      }
    }

    // Use findOneAndUpdate for atomic upsert to prevent race condition
    // This prevents duplicate records even with concurrent requests
    const isLate = checkLateStatus(now, shiftInfo);

    // Upload photo BEFORE database operation
    let photoNotes = "";
    if (photoFile) {
      try {
        const uploadResult = await uploadToCloudinary(
          photoFile,
          `attendance/${userId}/${dateOnly.toISOString().split("T")[0]}`
        );
        photoNotes = `[Ảnh: ${uploadResult.url}]`;
      } catch (uploadError) {
        console.error(
          "[attendance] Photo upload failed during check-in:",
          uploadError
        );
      }
    }

    const rawResult = await AttendanceModel.findOneAndUpdate(
      { userId, date: dateOnly },
      {
        $setOnInsert: {
          userId,
          date: dateOnly,
          checkIn: now,
          checkInLatitude: latitude,
          checkInLongitude: longitude,
          locationId: remoteWorker ? null : branchResult.branch._id,
          status: isLate ? "late" : "present",
          notes: photoNotes,
          lowGpsAccuracy,
          isRemote: remoteWorker,
          ...(remoteWorker ? { approvalStatus: "PENDING" } : {}),
        },
      },
      {
        upsert: true,
        new: true,
        setDefaultsOnInsert: true,
        includeResultMetadata: true,
      }
    );

    // Mongoose 7+ with includeResultMetadata returns { value, lastErrorObject, ok }
    // Fallback: if rawResult itself is the document (no includeResultMetadata support)
    let attendance = rawResult?.value || rawResult;

    // If updatedExisting is true, the document already existed → user already checked in
    const updatedExisting = rawResult?.lastErrorObject?.updatedExisting;
    if (updatedExisting) {
      return {
        success: false,
        data: null,
        error: "Bạn đã chấm công vào hôm nay rồi.",
        code: "ALREADY_CHECKED_IN",
      };
    }

    // If attendance is still undefined, re-query from DB
    if (!attendance || !attendance._id) {
      attendance = await AttendanceModel.findOne({ userId, date: dateOnly }).lean();
    }

    if (!attendance) {
      return {
        success: false,
        data: null,
        error: "Không thể tạo bản ghi chấm công. Vui lòng thử lại.",
      };
    }

    // Emit real-time update to user and admins
    try {
      const attendanceData = {
        _id: attendance._id.toString(),
        userId: attendance.userId.toString(),
        date: attendance.date,
        checkIn: attendance.checkIn,
        checkOut: attendance.checkOut,
        status: attendance.status,
        workHours: attendance.workHours,
        locationId: attendance.locationId?.toString(),
        action: "check-in",
      };
      emitAttendanceUpdate(userId, attendanceData);
      emitAttendanceUpdateToAdmins(attendanceData);
    } catch (socketError) {
      console.error(
        "[attendance] Error emitting check-in update:",
        socketError
      );
      // Don't fail if socket emit fails
    }

    const statusMsg = attendance.status === "late" ? " (Đi muộn)" : "";
    const message = remoteWorker
      ? "Chấm công remote thành công! Đang chờ HR xác nhận."
      : `Chấm công thành công!${statusMsg} (${shiftInfo.shiftName})`;

    const faceMsg = faceVerified ? `✅ Khuôn mặt khớp (${(faceSimilarity * 100).toFixed(1)}%)` : `(Không xác thực khuôn mặt)`;
    console.log(`[attendance] ✅ CHECK-IN THÀNH CÔNG: ${message} ${faceMsg}`);

    return {
      success: true,
      data: {
        checkInTime: formatTime(attendance.checkIn),
        checkInDate: formatDateLabel(attendance.date),
        location: remoteWorker ? "Remote" : branchResult.branch.name,
        distance: remoteWorker ? null : `${branchResult.distance}m`,
        shiftName: shiftInfo.shiftName,
        shiftTime: `${shiftInfo.startTime} - ${shiftInfo.endTime}`,
        status: attendance.status,
        isRemote: remoteWorker,
        ...(remoteWorker ? { approvalStatus: "PENDING", requiresApproval: true } : {}),
        faceVerified,
        ...(faceSimilarity !== null && { faceSimilarity }),
      },
      error: null,
      message,
    };
  } catch (error) {
    if (error.code === 11000) {
      return {
        success: false,
        data: null,
        error: "Bạn đã chấm công vào hôm nay rồi.",
      };
    }
    return {
      success: false,
      data: null,
      error: "Có lỗi xảy ra khi chấm công. Vui lòng thử lại.",
    };
  }
};

/**
 * Process check-out
 * @param {string} userId - User ID
 * @param {number} latitude - Vĩ độ
 * @param {number} longitude - Kinh độ
 * @param {number} accuracy - Độ chính xác GPS
 * @param {Buffer|null} photoFile - Raw image Buffer (already extracted from Multer
 *   file object by the controller via `req.file.buffer`). Pass directly to
 *   `verifyUserFaceOptimized()` and Cloudinary upload helpers — do NOT access
 *   `.buffer` again as that would yield an ArrayBuffer instead of a Buffer.
 * @param {string|null} earlyCheckoutReason - Lý do check-out sớm (nếu < 30 phút)
 * @returns {Promise<Object>} { success, data, error }
 */
export const processCheckOut = async (
  userId,
  latitude,
  longitude,
  accuracy,
  photoFile,
  earlyCheckoutReason = null
) => {
  try {
    // Validate location
    const locationValidation = validateLocation(latitude, longitude);
    if (!locationValidation.valid) {
      return { success: false, data: null, error: locationValidation.message };
    }

    // Nhân viên remote: bỏ qua geofence nhưng vẫn log GPS coordinates
    const remoteWorker = await isUserRemote(userId);

    // Find valid branch (geofence check — blocking; bỏ qua nếu remote)
    let branchResult = null;
    if (!remoteWorker) {
      branchResult = await validateAndFindBranch(latitude, longitude);
      if (!branchResult.valid) {
        return {
          success: false,
          data: null,
          error: `Bạn cách văn phòng gần nhất ${branchResult.distance}m. Vui lòng đến gần hơn (trong vòng ${MAX_DISTANCE}m) để check-out.`,
        };
      }
    }

    // GPS accuracy: warning only — nếu đã trong geofence thì không block
    const lowGpsAccuracy =
      !!accuracy &&
      Number(accuracy) > ATTENDANCE_CONFIG.GPS_ACCURACY_THRESHOLD;

    const now = new Date();
    const dateOnly = getDateOnly(now);

    // Thông tin ngày trong tuần (theo giờ VN, không theo giờ server)
    const dayOfWeek = getVNDayOfWeek(now);
    const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;

    // ── Face verification for check-out — BLOCKING when face is registered ──
    // Previously this was informational-only (just logged a warning), which
    // let anyone with a registered user's credentials check-out on their
    // behalf. Now mirrors check-in: if the user has a registered face and we
    // have a photo, the verification must succeed.
    let faceVerified = false;
    let faceSimilarity = null;
    const shouldAutoVerify = FACE_RECOGNITION_CONFIG.ENABLED && FACE_RECOGNITION_CONFIG.AUTO_VERIFY_WHEN_REGISTERED;
    const requireFaceVerification = ATTENDANCE_CONFIG.REQUIRE_FACE_VERIFICATION;

    if (shouldAutoVerify && photoFile) {
      try {
        const faceData = await cacheAside(
          `face_data:${userId}`,
          600,
          () => UserModel.findById(userId).select("faceData").lean().then((u) => u?.faceData ?? null)
        );
        const hasRegisteredFace = faceData?.isRegistered && faceData?.embeddings?.length > 0;

        if (hasRegisteredFace) {
          const faceService = getFaceService();
          const result = await faceService.verifyUserFaceOptimized(
            userId,
            photoFile,
            faceData
          );
          faceVerified = result.match;
          faceSimilarity = result.similarity;

          if (faceVerified) {
            console.log(`[attendance] ✅ Khuôn mặt khớp (Độ tương đồng: ${(result.similarity * 100).toFixed(1)}%)`);
          } else {
            console.log(`[attendance] ❌ Khuôn mặt KHÔNG khớp (Độ tương đồng: ${(result.similarity * 100).toFixed(1)}%)`);
          }

          // Passive Anti-Spoofing — always blocking on check-out too.
          if (result.antiSpoofing && result.antiSpoofing.is_real === false) {
            return {
              success: false,
              data: null,
              error: `Phát hiện giả mạo khuôn mặt (${result.antiSpoofing.attack_type || "unknown"}). Vui lòng sử dụng khuôn mặt thật.`,
              code: "SPOOF_DETECTED",
            };
          }

          if (!faceVerified) {
            return {
              success: false,
              data: null,
              error: `Khuôn mặt không khớp khi check-out (Độ tương đồng: ${(result.similarity * 100).toFixed(1)}%). Vui lòng thử lại.`,
              code: "FACE_VERIFICATION_FAILED",
              similarity: result.similarity,
            };
          }
        }
      } catch (error) {
        if (error instanceof SpoofDetectedError) {
          return {
            success: false,
            data: null,
            error: `Phát hiện giả mạo khuôn mặt (${error.antiSpoofingData?.attack_type || "unknown"}). Vui lòng sử dụng khuôn mặt thật.`,
            code: "SPOOF_DETECTED",
          };
        }
        if (requireFaceVerification) {
          return {
            success: false,
            data: null,
            error: `Không thể xác thực khuôn mặt khi check-out: ${error.message}`,
            code: "FACE_VERIFICATION_ERROR",
          };
        }
        console.warn(`[attendance] Check-out face verification error (non-blocking): ${error.message}`);
      }
    }

    // Find attendance record
    const attendance = await AttendanceModel.findOne({
      userId,
      date: dateOnly,
    });

    if (!attendance || !attendance.checkIn) {
      return {
        success: false,
        data: null,
        error: "Bạn chưa check-in hôm nay. Vui lòng check-in trước.",
        code: "NOT_CHECKED_IN",
      };
    }

    if (attendance.checkOut) {
      return {
        success: false,
        data: null,
        error: "Bạn đã check-out hôm nay rồi.",
        code: "ALREADY_CHECKED_OUT",
      };
    }

    // Get schedule and shift info
    const schedule = await getUserSchedule(userId, dateOnly);

    if (isWeekend) {
      const hasWeekendShift = schedule && schedule.status !== "off";
      const weekendEnvEnabled =
        process.env.ENABLE_WEEKEND_CHECKIN === "true";

      if (!hasWeekendShift && !weekendEnvEnabled) {
        const dayName = dayOfWeek === 0 ? "Chủ Nhật" : "Thứ Bảy";
        return {
          success: false,
          data: null,
          error: `Không thể check-out vào ${dayName}. Hệ thống chỉ cho phép chấm công từ Thứ Hai đến Thứ Sáu hoặc khi có ca làm việc được gán cuối tuần.`,
          code: "WEEKEND_NOT_ALLOWED",
        };
      }
    }

    const shiftInfo = await getShiftInfo(schedule);

    // Calculate work time
    const checkInTime = new Date(attendance.checkIn);
    const hoursWorked = (now - checkInTime) / (1000 * 60 * 60);
    const minutesWorked = hoursWorked * 60;

    // Validate minimum work time (30 phút)
    const workHoursValidation = validateWorkHours(hoursWorked, shiftInfo);

    // Xử lý early checkout (< 30 phút)
    if (!workHoursValidation.valid) {
      // Nếu không có lý do → từ chối
      if (!earlyCheckoutReason) {
        return {
          success: false,
          data: {
            hoursWorked: Math.round(hoursWorked * 100) / 100,
            minutesWorked: Math.round(minutesWorked),
            minRequiredMinutes: workHoursValidation.minRequiredMinutes,
            remainingMinutes: workHoursValidation.remainingMinutes,
            shiftName: shiftInfo.shiftName,
            requiresReason: true,
          },
          error: workHoursValidation.message,
          code: "INSUFFICIENT_WORK_HOURS",
        };
      }

      // Có lý do → cho phép nhưng cần duyệt
      attendance.checkOut = now;
      attendance.checkOutLatitude = latitude;
      attendance.checkOutLongitude = longitude;
      attendance.earlyCheckoutReason = earlyCheckoutReason;
      attendance.approvalStatus = "PENDING";
      attendance.workCredit = 0; // Tạm thời = 0, chờ duyệt
      attendance.lowGpsAccuracy = lowGpsAccuracy;
    } else {
      // Check-out bình thường (>= 30 phút)
      attendance.checkOut = now;
      attendance.checkOutLatitude = latitude;
      attendance.checkOutLongitude = longitude;
      attendance.lowGpsAccuracy = lowGpsAccuracy;

      // Bản ghi remote: reset về PENDING để HR/Admin duyệt lại dữ liệu
      // check-in + check-out đầy đủ.
      if (attendance.isRemote || remoteWorker) {
        attendance.approvalStatus = "PENDING";
        attendance.workCredit = 0;
      }
    }

    // Tính work credit (nếu không phải early checkout cần duyệt)
    if (attendance.approvalStatus !== "PENDING") {
      const workCreditResult = calculateWorkCredit(hoursWorked, shiftInfo);
      if (workCreditResult.error) {
        return {
          success: false,
          data: null,
          error: workCreditResult.error,
          code: "INSUFFICIENT_WORK_HOURS",
        };
      }
      attendance.workCredit = workCreditResult.credit;
    }

    const checkOutInfo = checkEarlyLeaveOrOvertime(now, shiftInfo);

    let additionalNote = "";
    if (checkOutInfo.isEarlyLeave) {
      additionalNote = `\n[Về sớm ${checkOutInfo.minutesEarly} phút - ${shiftInfo.shiftName}]`;
    } else if (checkOutInfo.isOvertime) {
      additionalNote = `\n[Tăng ca ${checkOutInfo.minutesOvertime} phút - ${shiftInfo.shiftName}]`;
    }

    // Upload photo if provided
    if (photoFile) {
      const photoResult = await uploadPhoto(photoFile, "attendance/checkouts");
      if (photoResult.success) {
        attendance.notes =
          addPhotoToNotes(attendance.notes, photoResult.url, "checkout") +
          additionalNote;
      } else if (additionalNote) {
        attendance.notes = attendance.notes
          ? `${attendance.notes}${additionalNote}`
          : additionalNote.trim();
      }
    } else if (additionalNote) {
      attendance.notes = attendance.notes
        ? `${attendance.notes}${additionalNote}`
        : additionalNote.trim();
    }

    attendance.calculateWorkHours();
    await attendance.save();

    // Emit real-time update to user and admins
    try {
      const attendanceData = {
        _id: attendance._id.toString(),
        userId: attendance.userId.toString(),
        date: attendance.date,
        checkIn: attendance.checkIn,
        checkOut: attendance.checkOut,
        status: attendance.status,
        workHours: attendance.workHours,
        locationId: attendance.locationId?.toString(),
        action: "check-out",
      };
      emitAttendanceUpdate(userId, attendanceData);
      emitAttendanceUpdateToAdmins(attendanceData);
    } catch (socketError) {
      console.error(
        "[attendance] Error emitting check-out update:",
        socketError
      );
      // Don't fail if socket emit fails
    }

    const workHours = attendance.workHours
      ? `${Math.floor(attendance.workHours)}h ${Math.round(
        (attendance.workHours % 1) * 60
      )}m`
      : "0h";

    // Create message
    let message = `Check-out thành công! (${shiftInfo.shiftName})`;
    if (checkOutInfo.isEarlyLeave) {
      message = `Check-out thành công! Về sớm ${checkOutInfo.minutesEarly} phút (${shiftInfo.shiftName})`;
    } else if (checkOutInfo.isOvertime) {
      message = `Check-out thành công! Tăng ca ${checkOutInfo.minutesOvertime} phút (${shiftInfo.shiftName})`;
    }

    // Create message
    if (attendance.approvalStatus === "PENDING") {
      message = attendance.isRemote || remoteWorker
        ? `Chấm công remote thành công! Đang chờ HR xác nhận.`
        : `Check-out thành công! Yêu cầu của bạn đang chờ duyệt (${shiftInfo.shiftName})`;
    }

    const faceMsg = faceVerified ? `✅ Khuôn mặt khớp (${(faceSimilarity * 100).toFixed(1)}%)` : `(Không xác thực khuôn mặt)`;
    console.log(`[attendance] ✅ CHECK-OUT THÀNH CÔNG: ${message} ${faceMsg}`);

    return {
      success: true,
      data: {
        checkOutTime: formatTime(attendance.checkOut),
        checkOutDate: formatDateLabel(attendance.date),
        workHours,
        workCredit: attendance.workCredit,
        location: remoteWorker ? "Remote" : branchResult.branch.name,
        distance: remoteWorker ? null : `${branchResult.distance}m`,
        shiftName: shiftInfo.shiftName,
        shiftTime: `${shiftInfo.startTime} - ${shiftInfo.endTime}`,
        isEarlyLeave: checkOutInfo.isEarlyLeave,
        isOvertime: checkOutInfo.isOvertime,
        minutesEarly: checkOutInfo.minutesEarly,
        minutesOvertime: checkOutInfo.minutesOvertime,
        approvalStatus: attendance.approvalStatus,
        requiresApproval: attendance.approvalStatus === "PENDING",
        isRemote: attendance.isRemote || remoteWorker,
        faceVerified,
        ...(faceSimilarity !== null && { faceSimilarity }),
      },
      error: null,
      message,
    };
  } catch (error) {
    return {
      success: false,
      data: null,
      error: "Có lỗi xảy ra khi check-out. Vui lòng thử lại.",
    };
  }
};

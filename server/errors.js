'use strict';

/** 统一的业务错误：会被 API 层转成 {error:{code,message}} 与对应状态码。 */
class ApiError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra || null;
  }
}

const badRequest = (code, message, extra) => new ApiError(400, code, message, extra);
const unauthorized = (message = '登录状态已失效，请重新登录') => new ApiError(401, 'UNAUTHORIZED', message);
const forbidden = (message = '无权访问该资源') => new ApiError(403, 'FORBIDDEN', message);
/* 需要具体错误码的 403（邀请码、注册闸门等），前端要按 code 分支处理 */
const forbiddenAs = (code, message, extra) => new ApiError(403, code, message, extra);
const notFound = (message = '资源不存在') => new ApiError(404, 'NOT_FOUND', message);
const tooMany = (message, extra) => new ApiError(429, 'RATE_LIMITED', message, extra);
const conflict = (message) => new ApiError(409, 'CONFLICT', message);
/* 需要具体错误码的 409：前端要按 code 分支，或消息里得说明是哪一类冲突。
   不加这个的话，两参数调用会把第一个参数当消息体，用户看到的是英文枚举名。 */
const conflictAs = (code, message, extra) => new ApiError(409, code, message, extra);

module.exports = {
  ApiError,
  badRequest,
  unauthorized,
  forbidden,
  forbiddenAs,
  notFound,
  tooMany,
  conflict,
  conflictAs
};

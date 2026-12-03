/**
 * 与 /api 通信的唯一入口。
 * 所有写请求都带 x-shoushi-csrf 头，服务端会校验来源。
 */

export class ApiError extends Error {
  constructor(status, code, message, extra) {
    super(message || '请求失败');
    this.status = status;
    this.code = code;
    this.extra = extra || {};
  }
}

const isLoginPage = () => location.pathname === '/login';

async function request(path, { method = 'GET', body, headers = {} } = {}) {
  const opts = {
    method,
    credentials: 'same-origin',
    headers: { 'x-shoushi-csrf': '1', ...headers }
  };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(`/api${path}`, opts);
  } catch {
    throw new ApiError(0, 'NETWORK', '网络连接失败，请检查服务是否在运行');
  }

  const type = res.headers.get('content-type') || '';
  const data = type.includes('application/json') ? await res.json().catch(() => null) : null;

  if (res.status === 401 && !isLoginPage()) {
    location.assign('/login?next=' + encodeURIComponent(location.pathname));
    throw new ApiError(401, 'UNAUTHORIZED', '登录状态已失效');
  }
  if (!res.ok) {
    const err = data && data.error ? data.error : {};
    throw new ApiError(res.status, err.code || 'ERROR', err.message || `请求失败（${res.status}）`, err);
  }
  return data;
}

export const api = {
  get: (path) => request(path),
  post: (path, body) => request(path, { method: 'POST', body: body || {} }),
  patch: (path, body) => request(path, { method: 'PATCH', body: body || {} }),
  put: (path, body) => request(path, { method: 'PUT', body: body || {} }),
  del: (path, body) => request(path, { method: 'DELETE', body: body || {} })
};

/** 文件以原始字节上传，避免 Base64 膨胀；用 XHR 换取进度事件。 */
export function uploadTo(path, file, headers = {}, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api${path}`);
    xhr.setRequestHeader('x-shoushi-csrf', '1');
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name || '未命名文件'));
    for (const [key, value] of Object.entries(headers)) {
      xhr.setRequestHeader(key, value);
    }
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        data = null;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
      } else {
        const err = (data && data.error) || {};
        reject(new ApiError(xhr.status, err.code || 'UPLOAD_FAILED', err.message || '上传失败'));
      }
    };
    xhr.onerror = () => reject(new ApiError(0, 'NETWORK', '上传中断，请检查网络'));
    xhr.send(file);
  });
}

export function uploadFile(file, onProgress) {
  return uploadTo('/files', file, {}, onProgress);
}

/** 导出 JSON：带 Cookie 的普通下载即可。 */
export function downloadExport() {
  const a = document.createElement('a');
  a.href = '/api/me/export';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

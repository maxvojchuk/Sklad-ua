import * as Cloud from "./cloud.js";

const ADMIN_KEY = "warehouse_admin_auth_v1";
const EMPLOYEES_KEY = "warehouse_employee_auth_v1";
const SESSION_KEY = "warehouse_session_v1";
const ATTEMPTS_KEY = "warehouse_login_attempts_v1";
const LOCKOUT_KEY = "warehouse_login_lockout_v1";
const ITERATIONS = 100000;
const SESSION_TIMEOUT = 30 * 60 * 1000;

let onRoleChange = () => {};
let activityTimer = null;

function bytesToBase64(bytes) {
  let value = "";
  bytes.forEach(byte => value += String.fromCharCode(byte));
  return btoa(value);
}

function base64ToBytes(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

async function derivePassword(password, salt) {
  if (!globalThis.crypto?.subtle) throw new Error("Web Crypto недоступний у цьому браузері.");
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    hash: "SHA-256",
    salt,
    iterations: ITERATIONS
  }, key, 256);
  return new Uint8Array(bits);
}

async function createCredential(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derivePassword(password, salt);
  return { salt: bytesToBase64(salt), hash: bytesToBase64(hash), iterations: ITERATIONS };
}

function constantTimeEqual(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left[index] ^ right[index];
  return difference === 0;
}

async function verifyPassword(password, credential) {
  const salt = base64ToBytes(credential.salt);
  const expected = base64ToBytes(credential.hash);
  const actual = await derivePassword(password, salt);
  return constantTimeEqual(actual, expected);
}

function readJson(key, fallback) {
  try {
    const value = localStorage.getItem(key);
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

export function getEmployees() {
  const employees = readJson(EMPLOYEES_KEY, []);
  return Array.isArray(employees) ? employees : [];
}

function saveEmployees(employees) {
  writeJson(EMPLOYEES_KEY, employees);
}

export function hasAdminPassword() {
  const admin = readJson(ADMIN_KEY, null);
  return Boolean(admin?.salt && admin?.hash);
}

export function getSession() {
  try {
    const session = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
    if (!session?.role || !["guest", "employee", "admin"].includes(session.role)) return { role: "guest" };
    if (session.role !== "guest" && Date.now() - Number(session.lastActivity) >= SESSION_TIMEOUT) {
      sessionStorage.removeItem(SESSION_KEY);
      return { role: "guest" };
    }
    return session;
  } catch {
    return { role: "guest" };
  }
}

export function getRole() {
  return getSession().role;
}

export function isEmployeeActive(login) {
  return getEmployees().some(employee =>
    employee.login.toLocaleLowerCase("uk") === login.toLocaleLowerCase("uk") && employee.active !== false
  );
}

export function requireRole(role) {
  const current = getRole();
  const ranks = { guest: 0, employee: 1, admin: 2 };
  if (ranks[current] >= ranks[role]) return true;
  openLoginModal();
  return false;
}

function saveSession(role, details = {}) {
  const session = { role, login: details.login || "", employeeId: details.employeeId || "", lastActivity: Date.now() };
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
  onRoleChange();
}

export function logout() {
  sessionStorage.removeItem(SESSION_KEY);
  if (Cloud.isReady()) {
    Cloud.logoutToGuest().finally(onRoleChange);
  } else {
    onRoleChange();
  }
}

export function setRoleChangeHandler(handler) {
  onRoleChange = typeof handler === "function" ? handler : () => {};
}

export function startActivityWatcher(onSessionExpired) {
  const check = () => {
    const session = getSession();
    if (session.role === "guest") return;
    const changed = { ...session, lastActivity: Date.now() };
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(changed));
  };
  const expireCheck = () => {
    const session = getSession();
    if (session.role !== "guest") return;
    if (sessionStorage.getItem(SESSION_KEY) === null) return;
  };
  ["mousedown", "keydown", "touchstart", "scroll"].forEach(eventName => {
    window.addEventListener(eventName, check, { passive: true });
  });
  clearInterval(activityTimer);
  activityTimer = setInterval(() => {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return;
    let session;
    try { session = JSON.parse(raw); } catch { session = null; }
    if (!session?.role || session.role === "guest") return;
    if (Date.now() - Number(session.lastActivity) >= SESSION_TIMEOUT) {
      sessionStorage.removeItem(SESSION_KEY);
      onRoleChange();
      if (typeof onSessionExpired === "function") onSessionExpired();
    }
  }, 15000);
  expireCheck();
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function passwordStrength(password) {
  let score = 0;
  if (password.length >= 8) score++;
  if (password.length >= 12) score++;
  if (/[a-zа-я]/i.test(password) && /\d/.test(password)) score++;
  if (/[^a-zа-я0-9]/i.test(password) && password.length >= 10) score++;
  return score;
}

function strengthLabel(password) {
  const score = passwordStrength(password);
  return ["Дуже слабкий", "Слабкий", "Середній", "Надійний", "Дуже надійний"][score] || "Дуже слабкий";
}

function showModal(title, body, submitLabel = "Продовжити") {
  const overlay = document.getElementById("overlay");
  overlay.innerHTML = `<div class="modal-backdrop auth-backdrop"><form class="modal auth-modal" id="authModalForm" aria-label="${escapeHtml(title)}"><div class="modal-head"><h2>${escapeHtml(title)}</h2><button type="button" class="btn btn-small" data-auth-close aria-label="Закрити вікно входу">✕</button></div><div class="modal-body">${body}</div><div class="modal-foot"><button type="button" class="btn" data-auth-close>Скасувати</button><button class="btn btn-primary" type="submit">${escapeHtml(submitLabel)}</button></div></form></div>`;
  overlay.querySelectorAll(".password-field").forEach(field => {
    const input = field.querySelector('input[type="password"], input[type="text"]');
    const toggle = field.querySelector("[data-password-toggle]");
    if (!input || !toggle) return;
    const updateVisibility = () => {
      toggle.hidden = input.value.length === 0;
      field.classList.toggle("password-empty", input.value.length === 0);
      if (!input.value) input.type = "password";
    };
    input.addEventListener("input", updateVisibility);
    updateVisibility();
  });
  overlay.querySelectorAll("[data-auth-close]").forEach(button => button.addEventListener("click", () => overlay.innerHTML = ""));
  const backdrop = overlay.querySelector(".auth-backdrop");
  backdrop?.addEventListener("click", event => {
    if (event.target === backdrop) overlay.innerHTML = "";
  });
  return overlay;
}

function getLock(key) {
  const locks = readJson(LOCKOUT_KEY, {});
  return locks[key] || null;
}

function setLock(key, until) {
  const locks = readJson(LOCKOUT_KEY, {});
  locks[key] = until;
  writeJson(LOCKOUT_KEY, locks);
}

function clearLock(key) {
  const locks = readJson(LOCKOUT_KEY, {});
  delete locks[key];
  writeJson(LOCKOUT_KEY, locks);
  const attempts = readJson(ATTEMPTS_KEY, {});
  delete attempts[key];
  writeJson(ATTEMPTS_KEY, attempts);
}

function getRemainingAttempts(key) {
  const lock = getLock(key);
  if (!lock) return 0;
  return Math.max(0, Math.ceil((Number(lock) - Date.now()) / 1000));
}

function recordFailedAttempt(key) {
  const attempts = readJson(ATTEMPTS_KEY, {});
  const next = Number(attempts[key] || 0) + 1;
  attempts[key] = next;
  writeJson(ATTEMPTS_KEY, attempts);
  if (next >= 5) {
    const groups = Math.floor((next - 5) / 5);
    const delay = 60000 * (groups === 0 ? 1 : 2 ** groups);
    setLock(key, Date.now() + delay);
  }
  return next;
}

export function openLoginModal(onSuccess) {
  if (!Cloud.isReady() && !hasAdminPassword()) {
    openAdminSetupModal(onSuccess);
    return;
  }
  const overlay = showModal("Вхід до системи", `
    <div class="auth-role-switch" role="radiogroup" aria-label="Тип облікового запису">
      <button type="button" class="auth-role active" data-auth-role="employee" role="radio" aria-checked="true">Працівник</button>
      <button type="button" class="auth-role" data-auth-role="admin" role="radio" aria-checked="false">Адміністратор</button>
    </div>
    <div class="form-grid auth-login-fields">
      <div class="form-group full" id="authLoginGroup"><label for="authLogin">${Cloud.isReady() ? "Email" : "Логін"}</label><input id="authLogin" name="login" autocomplete="${Cloud.isReady() ? "email" : "username"}" maxlength="190" type="${Cloud.isReady() ? "email" : "text"}"></div>
      <div class="form-group full"><label for="authPassword">Пароль</label><div class="password-field"><input id="authPassword" name="password" type="password" autocomplete="current-password" aria-describedby="authError"><button type="button" class="password-toggle" data-password-toggle aria-controls="authPassword" aria-label="Показати пароль">Показати</button></div></div>
      <p class="auth-error full" id="authError" role="alert" aria-live="polite"></p>
    </div>
  `, "Увійти");
  let selectedRole = "employee";
  const form = overlay.querySelector("#authModalForm");
  const loginInput = form.querySelector("#authLogin");
  const passwordInput = form.querySelector("#authPassword");
  const error = form.querySelector("#authError");
  const loginGroup = form.querySelector("#authLoginGroup");

  form.querySelectorAll("[data-auth-role]").forEach(button => {
    button.addEventListener("click", () => {
      selectedRole = button.dataset.authRole;
      form.querySelectorAll("[data-auth-role]").forEach(roleButton => {
        const active = roleButton === button;
        roleButton.classList.toggle("active", active);
        roleButton.setAttribute("aria-checked", String(active));
      });
      loginGroup.hidden = !Cloud.isReady() && selectedRole === "admin";
      form.querySelector('label[for="authLogin"]').textContent = Cloud.isReady() ? "Email" : "Логін";
      passwordInput.setAttribute("autocomplete", selectedRole === "admin" ? "current-password" : "current-password");
      form.querySelector('label[for="authPassword"]').textContent = selectedRole === "admin" ? "Пароль адміністратора" : "Пароль";
      error.textContent = "";
      (selectedRole === "admin" ? passwordInput : loginInput).focus();
    });
  });

  form.querySelector("[data-password-toggle]").addEventListener("click", event => {
    const hidden = passwordInput.type === "password";
    passwordInput.type = hidden ? "text" : "password";
    event.currentTarget.textContent = hidden ? "Сховати" : "Показати";
    event.currentTarget.setAttribute("aria-label", hidden ? "Сховати пароль" : "Показати пароль");
  });

  form.onsubmit = async event => {
    event.preventDefault();
    const login = loginInput.value.trim();
    const password = passwordInput.value;
    if (Cloud.isReady()) {
      if (!login) {
        error.textContent = "Введіть email.";
        loginInput.setAttribute("aria-invalid", "true");
        loginInput.focus();
        return;
      }
      if (!password) {
        error.textContent = "Введіть пароль.";
        passwordInput.setAttribute("aria-invalid", "true");
        passwordInput.focus();
        return;
      }
      try {
        const cloudRole = await Cloud.loginWithEmail(login, password, selectedRole);
        saveSession(cloudRole === "admin" ? "admin" : "employee", {
          login,
          employeeId: cloudRole === "worker" ? "" : ""
        });
        overlay.innerHTML = "";
        if (typeof onSuccess === "function") onSuccess();
      } catch (errorObject) {
        const code = errorObject?.code || "";
        if (code === "auth/invalid-credential" || code === "auth/wrong-password" || code === "auth/user-not-found") {
          error.textContent = "Невірний email або пароль.";
        } else {
          error.textContent = errorObject.message || "Не вдалося увійти.";
        }
        passwordInput.setAttribute("aria-invalid", "true");
        passwordInput.focus();
      }
      return;
    }
    const key = selectedRole === "admin" ? "admin" : `employee:${login.toLocaleLowerCase("uk")}`;
    const remaining = getRemainingAttempts(key);
    if (remaining > 0) {
      error.textContent = `Вхід тимчасово заблоковано. Спробуйте через ${remaining} с.`;
      passwordInput.setAttribute("aria-invalid", "true");
      return;
    }

    try {
      let valid = false;
      if (selectedRole === "admin") {
        valid = await verifyPassword(password, readJson(ADMIN_KEY, {}));
      } else {
        if (!login) {
          error.textContent = "Введіть логін.";
          loginInput.setAttribute("aria-invalid", "true");
          loginInput.focus();
          return;
        }
        const employee = getEmployees().find(item =>
          item.login.toLocaleLowerCase("uk") === login.toLocaleLowerCase("uk") && item.active !== false
        );
        valid = Boolean(employee && await verifyPassword(password, employee));
      }
      if (!valid) {
        const attempts = recordFailedAttempt(key);
        error.textContent = attempts >= 5
          ? "Занадто багато невдалих спроб. Вхід заблоковано на 60 секунд."
          : "Невірний логін або пароль.";
        passwordInput.setAttribute("aria-invalid", "true");
        passwordInput.focus();
        return;
      }
      clearLock(key);
      if (selectedRole === "admin") saveSession("admin");
      else saveSession("employee", { login, employeeId: getEmployees().find(item =>
        item.login.toLocaleLowerCase("uk") === login.toLocaleLowerCase("uk")
      )?.id || "" });
      overlay.innerHTML = "";
      if (typeof onSuccess === "function") onSuccess();
    } catch (errorObject) {
      error.textContent = errorObject.message || "Не вдалося перевірити пароль.";
    }
  };
  loginInput.focus();
}

export function openAdminSetupModal(onSuccess) {
  const overlay = showModal("Налаштування адміністратора", `
    <p class="auth-help">Створіть пароль адміністратора. Для цього браузера він зберігатиметься лише у захешованому вигляді.</p>
    <div class="form-grid auth-login-fields">
      <div class="form-group full"><label for="adminPassword1">Пароль адміністратора</label><div class="password-field"><input id="adminPassword1" type="password" autocomplete="new-password" minlength="8" aria-describedby="adminStrength adminError"><button type="button" class="password-toggle" data-password-toggle="adminPassword1" aria-label="Показати пароль">Показати</button></div></div>
      <div class="form-group full"><label for="adminPassword2">Повторіть пароль</label><div class="password-field"><input id="adminPassword2" type="password" autocomplete="new-password" minlength="8" aria-describedby="adminError"><button type="button" class="password-toggle" data-password-toggle="adminPassword2" aria-label="Показати пароль">Показати</button></div></div>
      <div class="auth-strength full"><span id="adminStrength">Складність: не задано</span></div>
      <p class="auth-error full" id="adminError" role="alert" aria-live="polite"></p>
    </div>
  `, "Зберегти пароль");
  const form = overlay.querySelector("#authModalForm");
  const first = form.querySelector("#adminPassword1");
  const second = form.querySelector("#adminPassword2");
  const strength = form.querySelector("#adminStrength");
  const error = form.querySelector("#adminError");
  first.focus();
  first.addEventListener("input", () => strength.textContent = `Складність: ${strengthLabel(first.value)}`);
  form.querySelectorAll("[data-password-toggle]").forEach(button => {
    button.addEventListener("click", () => {
      const input = form.querySelector(`#${button.dataset.passwordToggle}`);
      const hidden = input.type === "password";
      input.type = hidden ? "text" : "password";
      button.textContent = hidden ? "Сховати" : "Показати";
      button.setAttribute("aria-label", hidden ? "Сховати пароль" : "Показати пароль");
    });
  });
  form.onsubmit = async event => {
    event.preventDefault();
    if (first.value.length < 8) {
      error.textContent = "Пароль має містити щонайменше 8 символів.";
      first.setAttribute("aria-invalid", "true");
      first.focus();
      return;
    }
    if (first.value !== second.value) {
      error.textContent = "Паролі не співпадають.";
      second.setAttribute("aria-invalid", "true");
      second.focus();
      return;
    }
    try {
      writeJson(ADMIN_KEY, await createCredential(first.value));
      saveSession("admin");
      overlay.innerHTML = "";
      if (typeof onSuccess === "function") onSuccess();
    } catch (errorObject) {
      error.textContent = errorObject.message || "Не вдалося зберегти пароль.";
    }
  };
}
export function openAccountsModal(onChange) {
  if (!requireRole("admin")) return;
  const employees = getEmployees();
  const cloudMode = Cloud.isReady();
  const overlay = showModal("Облікові записи працівників", `
    <div id="employeeCreateForm" class="form-grid">
      <div class="form-group"><label for="employeeLogin">${cloudMode ? "Email *" : "Логін *"}</label><input id="employeeLogin" name="login" required maxlength="190" autocomplete="${cloudMode ? "email" : "off"}" type="${cloudMode ? "email" : "text"}"></div>
      <div class="form-group"><label for="employeeName">ПІБ *</label><input id="employeeName" name="name" required maxlength="190" autocomplete="name"></div>
      <div class="form-group full"><label for="employeePassword">Початковий пароль *</label><div class="password-field"><input id="employeePassword" name="password" type="password" minlength="8" required autocomplete="new-password"><button type="button" class="password-toggle" data-password-toggle="employeePassword" aria-label="Показати пароль">Показати</button></div></div>
      <p class="auth-error full" id="employeeCreateError" role="alert" aria-live="polite"></p>
      <div class="form-group full"><button class="btn btn-primary" id="employeeCreateSubmit" type="button">Створити обліковий запис</button></div>
    </div>
    <div class="auth-account-list" id="employeeAccountList"></div>
  `, "Закрити");
  const form = overlay.querySelector("#authModalForm");
  const createForm = form.querySelector("#employeeCreateForm");
  const error = form.querySelector("#employeeCreateError");
  const passwordInput = form.querySelector("#employeePassword");
  form.querySelector("[data-password-toggle]").addEventListener("click", event => {
    const hidden = passwordInput.type === "password";
    passwordInput.type = hidden ? "text" : "password";
    event.currentTarget.textContent = hidden ? "Сховати" : "Показати";
  });

  const renderAccounts = async () => {
    const list = form.querySelector("#employeeAccountList");
    const currentEmployees = cloudMode ? await Cloud.getCloudEmployees() : getEmployees();
    list.innerHTML = currentEmployees.length ? currentEmployees.map(employee => `
      <article class="auth-account">
        <div><strong>${escapeHtml(employee.name)}</strong><div class="muted">${escapeHtml(employee.login || employee.email)} · ${employee.active === false ? "Вимкнено" : "Активний"}</div></div>
        <div class="auth-account-actions">
          <button type="button" class="btn btn-small" data-employee-action="reset" data-id="${escapeHtml(cloudMode ? employee.uid : employee.id)}">${cloudMode ? "Надіслати скидання" : "Скинути пароль"}</button>
          <button type="button" class="btn btn-small" data-employee-action="toggle" data-id="${escapeHtml(cloudMode ? employee.uid : employee.id)}">${employee.active === false ? "Увімкнути" : "Вимкнути"}</button>
          <button type="button" class="btn btn-small btn-danger" data-employee-action="delete" data-id="${escapeHtml(cloudMode ? employee.uid : employee.id)}">Видалити</button>
        </div>
      </article>
    `).join("") : `<p class="empty">Облікових записів працівників ще немає.</p>`;
  };
  renderAccounts();

  form.querySelector("#employeeCreateSubmit").addEventListener("click", async () => {
    const login = createForm.querySelector("#employeeLogin").value.trim();
    const name = createForm.querySelector("#employeeName").value.trim();
    const password = passwordInput.value;
    if (!login || !name || password.length < 8) {
      error.textContent = cloudMode
        ? "Заповніть email, ПІБ і пароль довжиною щонайменше 8 символів."
        : "Заповніть логін, ПІБ і пароль довжиною щонайменше 8 символів.";
      return;
    }
    if (cloudMode) {
      try {
        await Cloud.createWorkerAccount(name, login, password);
        createForm.querySelector("#employeeLogin").value = "";
        createForm.querySelector("#employeeName").value = "";
        passwordInput.value = "";
        error.textContent = "";
        await renderAccounts();
        if (typeof onChange === "function") onChange();
      } catch (errorObject) {
        error.textContent = errorObject.message || "Не вдалося створити працівника.";
      }
      return;
    }
    if (getEmployees().some(employee => employee.login.toLocaleLowerCase("uk") === login.toLocaleLowerCase("uk"))) {
      error.textContent = "Такий логін вже використовується.";
      return;
    }
    try {
      const credential = await createCredential(password);
      const employees = getEmployees();
      employees.push({
        id: globalThis.crypto?.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`,
        login,
        name,
        active: true,
        ...credential,
        createdAt: new Date().toISOString()
      });
      saveEmployees(employees);
      createForm.querySelector("#employeeLogin").value = "";
      createForm.querySelector("#employeeName").value = "";
      passwordInput.value = "";
      error.textContent = "";
      renderAccounts();
      if (typeof onChange === "function") onChange();
    } catch (errorObject) {
      error.textContent = errorObject.message || "Не вдалося створити обліковий запис.";
    }
  });

  form.addEventListener("click", async event => {
    const button = event.target.closest("[data-employee-action]");
    if (!button) return;
    const employeeId = button.dataset.id;
    if (cloudMode) {
      try {
        if (button.dataset.employeeAction === "delete") {
          if (!confirm("Видалити цього працівника (встановити active = false)?")) return;
          await Cloud.deleteCloudEmployee(employeeId);
        } else if (button.dataset.employeeAction === "toggle") {
          const employees = await Cloud.getCloudEmployees();
          const employee = employees.find(item => item.uid === employeeId);
          if (employee) await Cloud.setCloudEmployeeActive(employeeId, employee.active === false);
        } else {
          const employees = await Cloud.getCloudEmployees();
          const employee = employees.find(item => item.uid === employeeId);
          if (!employee?.email) throw new Error("Email працівника не знайдено.");
          await Cloud.sendWorkerPasswordReset(employee.email);
          alert("Посилання для скидання пароля надіслано.");
        }
        await renderAccounts();
        if (typeof onChange === "function") onChange();
      } catch (errorObject) {
        alert(errorObject.message || "Не вдалося змінити обліковий запис.");
      }
      return;
    }
    const employees = getEmployees();
    const employee = employees.find(item => item.id === employeeId);
    if (!employee) return;
    if (button.dataset.employeeAction === "delete") {
      if (!confirm(`Видалити обліковий запис «${employee.login}»?`)) return;
      saveEmployees(employees.filter(item => item.id !== employeeId));
    } else if (button.dataset.employeeAction === "toggle") {
      employee.active = employee.active === false;
      saveEmployees(employees);
    } else if (button.dataset.employeeAction === "reset") {
      const password = prompt("Введіть новий пароль працівника (мінімум 8 символів):");
      if (password === null) return;
      if (password.length < 8) {
        alert("Пароль має містити щонайменше 8 символів.");
        return;
      }
      try {
        Object.assign(employee, await createCredential(password));
        employee.updatedAt = new Date().toISOString();
        saveEmployees(employees);
      } catch (errorObject) {
        alert(errorObject.message || "Не вдалося змінити пароль.");
        return;
      }
    }
    renderAccounts();
    if (typeof onChange === "function") onChange();
  });
  form.onsubmit = event => {
    event.preventDefault();
    overlay.innerHTML = "";
  };
}

export function openChangeEmployeePasswordModal(onChange) {
  const session = getSession();
  if (session.role !== "employee") return;
  if (Cloud.isReady()) {
    const overlay = showModal("Зміна власного пароля", `
      <div class="form-grid">
        <div class="form-group full"><label for="employeeOldPassword">Старий пароль</label><input id="employeeOldPassword" type="password" autocomplete="current-password"></div>
        <div class="form-group full"><label for="employeeNewPassword">Новий пароль</label><input id="employeeNewPassword" type="password" minlength="8" autocomplete="new-password"></div>
        <div class="form-group full"><label for="employeeNewPassword2">Повторіть новий пароль</label><input id="employeeNewPassword2" type="password" minlength="8" autocomplete="new-password"></div>
        <p class="auth-error full" id="employeePasswordError" role="alert" aria-live="polite"></p>
      </div>
    `, "Змінити");
    const form = overlay.querySelector("#authModalForm");
    const oldPassword = form.querySelector("#employeeOldPassword");
    const newPassword = form.querySelector("#employeeNewPassword");
    const newPassword2 = form.querySelector("#employeeNewPassword2");
    const error = form.querySelector("#employeePasswordError");
    oldPassword.focus();
    form.onsubmit = async event => {
      event.preventDefault();
      if (newPassword.value.length < 8) {
        error.textContent = "Новий пароль має містити щонайменше 8 символів.";
        newPassword.focus();
        return;
      }
      if (newPassword.value !== newPassword2.value) {
        error.textContent = "Паролі не співпадають.";
        newPassword2.focus();
        return;
      }
      try {
        await Cloud.changeCloudPassword(oldPassword.value, newPassword.value);
        overlay.innerHTML = "";
        if (typeof onChange === "function") onChange();
      } catch (errorObject) {
        error.textContent = errorObject.message || "Не вдалося змінити пароль.";
      }
    };
    return;
  }
  const employee = getEmployees().find(item => item.id === session.employeeId);
  if (!employee) return;
  const overlay = showModal("Зміна власного пароля", `
    <div class="form-grid">
      <div class="form-group full"><label for="employeeOldPassword">Старий пароль</label><input id="employeeOldPassword" type="password" autocomplete="current-password"></div>
      <div class="form-group full"><label for="employeeNewPassword">Новий пароль</label><input id="employeeNewPassword" type="password" minlength="8" autocomplete="new-password"></div>
      <div class="form-group full"><label for="employeeNewPassword2">Повторіть новий пароль</label><input id="employeeNewPassword2" type="password" minlength="8" autocomplete="new-password"></div>
      <p class="auth-error full" id="employeePasswordError" role="alert" aria-live="polite"></p>
    </div>
  `, "Змінити");
  const form = overlay.querySelector("#authModalForm");
  const oldPassword = form.querySelector("#employeeOldPassword");
  const newPassword = form.querySelector("#employeeNewPassword");
  const newPassword2 = form.querySelector("#employeeNewPassword2");
  const error = form.querySelector("#employeePasswordError");
  oldPassword.focus();
  form.onsubmit = async event => {
    event.preventDefault();
    if (!await verifyPassword(oldPassword.value, employee)) {
      error.textContent = "Старий пароль невірний.";
      oldPassword.setAttribute("aria-invalid", "true");
      return;
    }
    if (newPassword.value.length < 8) {
      error.textContent = "Новий пароль має містити щонайменше 8 символів.";
      newPassword.focus();
      return;
    }
    if (newPassword.value !== newPassword2.value) {
      error.textContent = "Паролі не співпадають.";
      newPassword2.focus();
      return;
    }
    Object.assign(employee, await createCredential(newPassword.value));
    saveEmployees(getEmployees().map(item => item.id === employee.id ? employee : item));
    overlay.innerHTML = "";
    if (typeof onChange === "function") onChange();
  };
}

export function openChangeAdminPasswordModal(onChange) {
  if (!requireRole("admin")) return;
  if (Cloud.isReady()) {
    const overlay = showModal("Зміна пароля адміністратора", `
      <div class="form-grid">
        <div class="form-group full"><label for="adminOldPassword">Старий пароль</label><input id="adminOldPassword" type="password" autocomplete="current-password"></div>
        <div class="form-group full"><label for="adminNewPassword">Новий пароль</label><input id="adminNewPassword" type="password" minlength="8" autocomplete="new-password"></div>
        <div class="form-group full"><label for="adminNewPassword2">Повторіть новий пароль</label><input id="adminNewPassword2" type="password" minlength="8" autocomplete="new-password"></div>
        <p class="auth-error full" id="adminPasswordError" role="alert" aria-live="polite"></p>
      </div>
    `, "Змінити");
    const form = overlay.querySelector("#authModalForm");
    const oldPassword = form.querySelector("#adminOldPassword");
    const newPassword = form.querySelector("#adminNewPassword");
    const newPassword2 = form.querySelector("#adminNewPassword2");
    const error = form.querySelector("#adminPasswordError");
    oldPassword.focus();
    form.onsubmit = async event => {
      event.preventDefault();
      if (newPassword.value.length < 8) {
        error.textContent = "Новий пароль має містити щонайменше 8 символів.";
        newPassword.focus();
        return;
      }
      if (newPassword.value !== newPassword2.value) {
        error.textContent = "Паролі не співпадають.";
        newPassword2.focus();
        return;
      }
      try {
        await Cloud.changeCloudPassword(oldPassword.value, newPassword.value);
        overlay.innerHTML = "";
        if (typeof onChange === "function") onChange();
      } catch (errorObject) {
        error.textContent = errorObject.message || "Не вдалося змінити пароль.";
      }
    };
    return;
  }
  const overlay = showModal("Зміна пароля адміністратора", `
    <div class="form-grid">
      <div class="form-group full"><label for="adminOldPassword">Старий пароль</label><input id="adminOldPassword" type="password" autocomplete="current-password"></div>
      <div class="form-group full"><label for="adminNewPassword">Новий пароль</label><input id="adminNewPassword" type="password" minlength="8" autocomplete="new-password"></div>
      <div class="form-group full"><label for="adminNewPassword2">Повторіть новий пароль</label><input id="adminNewPassword2" type="password" minlength="8" autocomplete="new-password"></div>
      <p class="auth-error full" id="adminPasswordError" role="alert" aria-live="polite"></p>
    </div>
  `, "Змінити");
  const form = overlay.querySelector("#authModalForm");
  const oldPassword = form.querySelector("#adminOldPassword");
  const newPassword = form.querySelector("#adminNewPassword");
  const newPassword2 = form.querySelector("#adminNewPassword2");
  const error = form.querySelector("#adminPasswordError");
  oldPassword.focus();
  form.onsubmit = async event => {
    event.preventDefault();
    if (!await verifyPassword(oldPassword.value, readJson(ADMIN_KEY, {}))) {
      error.textContent = "Старий пароль невірний.";
      oldPassword.setAttribute("aria-invalid", "true");
      return;
    }
    if (newPassword.value.length < 8) {
      error.textContent = "Новий пароль має містити щонайменше 8 символів.";
      newPassword.focus();
      return;
    }
    if (newPassword.value !== newPassword2.value) {
      error.textContent = "Паролі не співпадають.";
      newPassword2.focus();
      return;
    }
    writeJson(ADMIN_KEY, await createCredential(newPassword.value));
    overlay.innerHTML = "";
    if (typeof onChange === "function") onChange();
  };
}
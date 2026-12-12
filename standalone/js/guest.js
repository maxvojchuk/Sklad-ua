import * as Cloud from "./cloud.js";
import { collection, getDocs, limit, query, where } from "firebase/firestore";
import { createInitialState } from "./seed.js";

const CART_KEY = "guest_cart_v1";
const RATE_KEY = "guest_last_order_v1";
let products = [];
let cart = readCart();
let submitting = false;
let confirmedOrderId = null;
let unsubscribeOrder = () => {};

function readCart() {
  try {
    const value = JSON.parse(localStorage.getItem(CART_KEY) || "[]");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function money(value) {
  return new Intl.NumberFormat("uk-UA", {
    style: "currency",
    currency: "UAH",
    maximumFractionDigits: 2
  }).format(Number(value) || 0);
}

function number(value) {
  return new Intl.NumberFormat("uk-UA", { maximumFractionDigits: 3 }).format(Number(value) || 0);
}

function toast(message, error = false) {
  const root = document.getElementById("guestToast");
  root.innerHTML = `<div class="toast${error ? " toast-error" : ""}" role="${error ? "alert" : "status"}">${escapeHtml(message)}</div>`;
  setTimeout(() => { root.innerHTML = ""; }, 3200);
}

function getProduct(id) {
  return products.find(product => Number(product.id) === Number(id));
}

function saveCart() {
  localStorage.setItem(CART_KEY, JSON.stringify(cart));
  if (typeof Cloud.saveGuestCart === "function") Cloud.saveGuestCart(cart);
  renderCart();
  renderCatalog();
  updateCartCount();
}

function updateCartCount() {
  const count = cart.reduce((sum, item) => sum + Number(item.qty || 0), 0);
  document.getElementById("guestCartCount").textContent = number(count);
}

function renderCatalog() {
  const queryText = document.getElementById("guestSearch").value.trim().toLocaleLowerCase("uk");
  const category = document.getElementById("guestCategory").value;
  const availability = document.getElementById("guestAvailability").value;
  const list = products.filter(product => {
    const matchesText = !queryText
      || String(product.name || "").toLocaleLowerCase("uk").includes(queryText)
      || String(product.barcode || "").includes(queryText);
    const matchesCategory = !category || product.category === category;
    const matchesAvailability = !availability
      || (availability === "available" ? Number(product.qty) > 0 : Number(product.qty) <= 0);
    return matchesText && matchesCategory && matchesAvailability;
  }).sort((left, right) => String(left.name).localeCompare(String(right.name), "uk"));

  document.getElementById("guestCatalog").innerHTML = list.length ? list.map(product => `
    <article class="guest-product-card">
      <div class="guest-product-body">
        <div class="guest-product-meta"><span>${escapeHtml(product.category)}</span><span>${escapeHtml(product.barcode)}</span></div>
        <h2>${escapeHtml(product.name)}</h2>
        <div class="guest-product-meta">
          <span>${escapeHtml(product.unit)}</span>
          <span>${Number(product.qty) > 0 ? `У наявності: ${number(product.qty)} ${escapeHtml(product.unit)}` : "Немає в наявності"}</span>
        </div>
        <div class="guest-product-price">${money(product.price)}</div>
      </div>
      <div class="guest-product-footer">
        <button type="button" class="btn btn-primary" data-guest-add="${escapeHtml(product.id)}" ${Number(product.qty) <= 0 ? "disabled" : ""}>До кошика</button>
      </div>
    </article>
  `).join("") : `<div class="empty">Товарів за вибраними умовами не знайдено.</div>`;
}

function renderCart() {
  const container = document.getElementById("guestCart");
  const items = cart.map(item => ({ item, product: getProduct(item.productId) })).filter(entry => entry.product);
  if (!items.length) {
    container.innerHTML = `<div class="panel empty">Кошик порожній. Додайте товари з каталогу.</div>`;
    document.getElementById("guestOrderForm").hidden = true;
    return;
  }
  document.getElementById("guestOrderForm").hidden = false;
  const total = items.reduce((sum, entry) => sum + entry.item.qty * entry.product.price, 0);
  container.innerHTML = `
    <div class="guest-cart-layout">
      <div class="guest-cart-items">
        ${items.map(({ item, product }) => `
          <div class="guest-cart-row">
            <strong>${escapeHtml(product.name)}</strong>
            <span>${money(product.price)}</span>
            <input type="number" min="0.001" max="${Number(product.qty)}" step="0.001" value="${item.qty}" data-guest-qty="${escapeHtml(product.id)}" aria-label="Кількість ${escapeHtml(product.name)}">
            <button type="button" class="btn btn-small btn-danger" data-guest-remove="${escapeHtml(product.id)}">Видалити</button>
          </div>
        `).join("")}
        <div class="guest-cart-row"><strong>Разом</strong><span></span><strong>${money(total)}</strong><span></span></div>
      </div>
    </div>
  `;
}

function showView(view) {
  document.getElementById("guestCatalogView").hidden = view !== "catalog";
  document.getElementById("guestCartView").hidden = view !== "cart";
  document.getElementById("guestConfirmationView").hidden = view !== "confirmation";
  document.querySelectorAll("[data-guest-view]").forEach(button => {
    button.classList.toggle("active", button.dataset.guestView === view);
  });
}

function normalizePhone(phone) {
  return phone.replace(/[^\d+]/g, "").trim();
}

function validatePhone(phone) {
  const normalized = normalizePhone(phone);
  return /^\+?\d[\d\s().-]{7,19}$/.test(phone) && normalized.replace(/\D/g, "").length >= 9;
}

function validateOrderForm(form) {
  if (form.elements.website.value) return "Підтвердження замовлення відхилено.";
  if (cart.length < 1) return "Кошик порожній.";
  if (cart.length > 50) return "Замовлення не може містити більше 50 позицій.";
  const name = form.elements.name.value.trim();
  const phone = form.elements.phone.value.trim();
  const email = form.elements.email.value.trim();
  const note = form.elements.note.value.trim();
  if (name.length < 2 || name.length > 190) return "Введіть ім’я довжиною від 2 до 190 символів.";
  if (!validatePhone(phone)) return "Введіть коректний номер телефону.";
  if (email && (email.length > 190 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    return "Введіть коректну адресу пошти.";
  }
  if (note.length > 2000) return "Коментар не може перевищувати 2000 символів.";
  for (const item of cart) {
    const product = getProduct(item.productId);
    const qty = Number(item.qty);
    if (!product || !Number.isFinite(qty) || qty <= 0 || qty > Number(product.qty)) {
      return "Перевірте товари та кількість у кошику.";
    }
  }
  const last = Number(localStorage.getItem(RATE_KEY) || 0);
  if (last && Date.now() - last < 30000) {
    const seconds = Math.ceil((30000 - (Date.now() - last)) / 1000);
    return `Повторне замовлення можна оформити через ${seconds} с.`;
  }
  return "";
}

async function submitOrder(event) {
  event.preventDefault();
  if (submitting) return;
  const form = event.currentTarget;
  const error = document.getElementById("guestOrderError");
  error.textContent = validateOrderForm(form);
  if (error.textContent) {
    form.querySelector('[aria-invalid="true"]')?.removeAttribute("aria-invalid");
    return;
  }

  if (!navigator.onLine || !Cloud.isReady()) {
    error.textContent = "Немає мережі або Firebase недоступний. Кошик збережено; спробуйте ще раз пізніше.";
    return;
  }

  submitting = true;
  const submit = document.getElementById("guestSubmit");
  submit.disabled = true;
  submit.textContent = "Оформлення…";
  try {
    const items = cart.map(item => {
      const product = getProduct(item.productId);
      return {
        productId: Number(product.id),
        productName: product.name,
        unit: product.unit,
        qty: Number(item.qty),
        price: Number(product.price)
      };
    });
    const created = await Cloud.createGuestOrder({
      name: form.elements.name.value.trim(),
      phone: form.elements.phone.value.trim(),
      email: form.elements.email.value.trim(),
      note: form.elements.note.value.trim(),
      date: new Date().toISOString(),
      items
    });
    localStorage.setItem(RATE_KEY, String(Date.now()));
    cart = [];
    localStorage.setItem(CART_KEY, "[]");
    await Cloud.clearGuestCart();
    confirmedOrderId = created.id;
    unsubscribeOrder();
    unsubscribeOrder = Cloud.subscribeGuestOrder(created.id, order => {
      if (!order) return;
      document.getElementById("guestConfirmationStatus").textContent =
        `Статус: ${order.status === "accepted" ? "Прийняте" : order.status === "shipped" ? "Відвантажене" : order.status === "cancelled" ? "Скасоване" : "Нове"}`;
    });
    document.getElementById("guestConfirmationTitle").textContent = `Замовлення №${created.number} прийнято`;
    showView("confirmation");
  } catch (errorObject) {
    error.textContent = errorObject.message || "Не вдалося оформити замовлення. Кошик не очищено.";
  } finally {
    submitting = false;
    submit.disabled = false;
    submit.textContent = "Оформити замовлення";
  }
}

async function lookupOrder(event) {
  event.preventDefault();
  const numberValue = document.getElementById("lookupNumber").value.trim();
  const phoneValue = document.getElementById("lookupPhone").value.trim();
  const error = document.getElementById("guestLookupError");
  error.textContent = "";
  if (!numberValue || !phoneValue) {
    error.textContent = "Введіть номер замовлення й телефон.";
    return;
  }
  if (!Cloud.isReady()) {
    error.textContent = "Перевірка статусу недоступна без мережі.";
    return;
  }
  try {
    const db = Cloud.getDb();
    const uid = Cloud.getUid();
    const result = await getDocs(query(
      collection(db, "orders"),
      where("number", "==", numberValue),
      where("phone", "==", phoneValue),
      where("creatorUid", "==", uid),
      limit(1)
    ));
    if (result.empty) {
      error.textContent = "Замовлення не знайдено.";
      return;
    }
    const order = result.docs[0].data();
    const statusNames = { new: "Нове", accepted: "Прийняте", shipped: "Відвантажене", cancelled: "Скасоване" };
    document.getElementById("guestConfirmationStatus").textContent = `Статус: ${statusNames[order.status] || "Нове"}`;
  } catch (errorObject) {
    error.textContent = "Не вдалося перевірити замовлення.";
  }
}

document.getElementById("guestSearch").addEventListener("input", renderCatalog);
document.getElementById("guestCategory").addEventListener("change", renderCatalog);
document.getElementById("guestAvailability").addEventListener("change", renderCatalog);
document.getElementById("guestOrderForm").addEventListener("submit", submitOrder);
document.getElementById("guestLookupForm").addEventListener("submit", lookupOrder);

document.querySelectorAll("[data-guest-view]").forEach(button => {
  button.addEventListener("click", () => showView(button.dataset.guestView));
});

document.getElementById("guestCatalog").addEventListener("click", event => {
  const button = event.target.closest("[data-guest-add]");
  if (!button) return;
  const product = getProduct(button.dataset.guestAdd);
  if (!product || Number(product.qty) <= 0) return;
  const existing = cart.find(item => Number(item.productId) === Number(product.id));
  if (existing) {
    if (existing.qty + 1 > Number(product.qty)) {
      toast("Кількість у кошику перевищує доступний залишок.", true);
      return;
    }
    existing.qty = Number((existing.qty + 1).toFixed(3));
  } else {
    if (cart.length >= 50) {
      toast("У кошику не може бути більше 50 позицій.", true);
      return;
    }
    cart.push({ productId: Number(product.id), qty: 1 });
  }
  saveCart();
  toast(`${product.name} додано до кошика.`);
});

document.getElementById("guestCart").addEventListener("change", event => {
  if (!event.target.matches("[data-guest-qty]")) return;
  const item = cart.find(entry => Number(entry.productId) === Number(event.target.dataset.guestQty));
  const product = getProduct(event.target.dataset.guestQty);
  const qty = Number(event.target.value);
  if (!item || !product || !Number.isFinite(qty) || qty <= 0 || qty > Number(product.qty)) {
    toast("Вкажіть коректну кількість не більшу за доступний залишок.", true);
    renderCart();
    return;
  }
  item.qty = qty;
  saveCart();
});

document.getElementById("guestCart").addEventListener("click", event => {
  const button = event.target.closest("[data-guest-remove]");
  if (!button) return;
  cart = cart.filter(item => Number(item.productId) !== Number(button.dataset.guestRemove));
  saveCart();
});

document.getElementById("guestNewOrder").addEventListener("click", () => {
  unsubscribeOrder();
  confirmedOrderId = null;
  document.getElementById("guestOrderForm").reset();
  showView("catalog");
});

Cloud.onStatus(status => {
  const label = document.getElementById("guestCloudStatus");
  label.textContent = status === "cloud" ? "● Підключено до хмари" : "● Локальний режим";
  label.classList.toggle("local", status !== "cloud");
});

Cloud.init().then(cloudReady => {
  if (!cloudReady) {
    products = createInitialState().products;
    renderCatalog();
    renderCart();
    updateCartCount();
    toast("Хмарний режим недоступний. Кошик збережено локально.", true);
  } else {
    if (cart.length) Cloud.saveGuestCart(cart);
  }
  Cloud.subscribeGuestProducts(productsList => {
    products = productsList.map(product => ({ ...product, id: Number(product.id) }));
    const categorySelect = document.getElementById("guestCategory");
    const selected = categorySelect.value;
    const categories = [...new Set(products.map(product => product.category).filter(Boolean))].sort((a, b) => a.localeCompare(b, "uk"));
    categorySelect.innerHTML = `<option value="">Усі категорії</option>${categories.map(category => `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`).join("")}`;
    categorySelect.value = selected;
    renderCatalog();
    renderCart();
    updateCartCount();
  });
});

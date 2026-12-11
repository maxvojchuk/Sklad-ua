import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  getFirestore,
  limit,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { getAuth, signInAnonymously } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import { firebaseConfig } from "./firebase-config.js";
import { createInitialState } from "./seed.js";

const statusNames = { new: "Нове", accepted: "Прийняте", shipped: "Відвантажене", cancelled: "Скасоване" };
const statusKeys = Object.fromEntries(Object.entries(statusNames).map(([key, value]) => [value, key]));
const documentStatuses = { posted: "Проведено", draft: "Чернетка", cancelled: "Скасовано" };

let app;
let db;
let auth;
let uid;
let ready = false;
let configured = false;
let cartTimer;
let subscriptions = [];
const statusListeners = new Set();
const cloudListeners = new Set();

const snapshot = { products: [], counterparties: [], documents: [], orders: [], cloudCarts: [] };
const deviceKey = "warehouse_device_id";

function deviceIdentifier() {
  let id = localStorage.getItem(deviceKey);
  if (!id) {
    id = globalThis.crypto?.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    localStorage.setItem(deviceKey, id);
  }
  return id;
}

function emitStatus(status) {
  statusListeners.forEach(listener => listener(status));
}

function emitSnapshot() {
  cloudListeners.forEach(listener => listener(snapshot));
}

function isConfigured() {
  return Boolean(firebaseConfig.apiKey && firebaseConfig.authDomain && firebaseConfig.projectId && firebaseConfig.appId);
}

async function seedCloud() {
  const existing = await getDocs(query(collection(db, "products"), limit(1)));
  if (!existing.empty) return;

  const seed = createInitialState();
  const batch = writeBatch(db);
  seed.products.forEach(product => batch.set(doc(db, "products", String(product.id)), product));
  seed.counterparties.forEach(partner => batch.set(doc(db, "counterparties", String(partner.id)), partner));
  seed.documents.forEach(document => batch.set(doc(db, "documents", String(document.id)), {
    ...document,
    status: document.status === "Проведено" ? "posted" : document.status === "Скасовано" ? "cancelled" : "draft"
  }));
  seed.orders.forEach(order => batch.set(doc(db, "orders", String(order.id)), {
    ...order,
    status: statusKeys[order.status] || "new",
    creatorUid: uid,
    createdAt: serverTimestamp()
  }));
  batch.set(doc(db, "meta", "counters"), { order: 1, document: 3, product: 50, counterparty: 10 });
  await batch.commit();
}

function subscribeCollection(name, field, mapper = value => value) {
  const unsubscribe = onSnapshot(collection(db, name), result => {
    snapshot[field] = result.docs.map(item => {
      const data = item.data();
      return mapper({ id: item.id, ...data });
    });
    emitSnapshot();
  }, () => {
    ready = false;
    emitStatus("offline");
  });
  subscriptions.push(unsubscribe);
}

function subscribeCarts() {
  const unsubscribe = onSnapshot(collection(db, "carts"), result => {
    snapshot.cloudCarts = result.docs.map(item => ({ deviceId: item.id, ...item.data() }))
      .filter(cart => Array.isArray(cart.items) && cart.items.length);
    emitSnapshot();
  }, () => emitStatus("offline"));
  subscriptions.push(unsubscribe);
}

export function unsubscribeAll() {
  subscriptions.forEach(unsubscribe => unsubscribe());
  subscriptions = [];
}

export async function init() {
  configured = isConfigured();
  if (!configured || typeof navigator === "undefined" || !navigator.onLine) {
    ready = false;
    emitStatus("local");
    return false;
  }

  try {
    app = initializeApp(firebaseConfig);
    auth = getAuth(app);
    db = getFirestore(app);
    const credential = await signInAnonymously(auth);
    uid = credential.user.uid;
    await seedCloud();
    ready = true;
    emitStatus("cloud");
    return true;
  } catch (error) {
    console.warn("Firebase недоступний, увімкнено локальний режим.", error);
    ready = false;
    emitStatus("local");
    return false;
  }
}

export function onStatus(listener) {
  statusListeners.add(listener);
  listener(ready ? "cloud" : "local");
  return () => statusListeners.delete(listener);
}

export function onCloudState(listener) {
  cloudListeners.add(listener);
  listener(snapshot);
  return () => cloudListeners.delete(listener);
}

export function getDeviceId() {
  return deviceIdentifier();
}

export function isReady() {
  return ready;
}

export async function saveCart(items) {
  if (!ready) return;
  clearTimeout(cartTimer);
  cartTimer = setTimeout(async () => {
    try {
      await setDoc(doc(db, "carts", getDeviceId()), {
        ownerUid: uid,
        items: items.map(item => ({ productId: Number(item.productId), qty: Number(item.qty) })),
        updatedAt: serverTimestamp()
      });
    } catch (error) {
      console.warn("Не вдалося зберегти кошик у хмарі.", error);
      emitStatus("offline");
    }
  }, 500);
}

export async function clearCart() {
  if (!ready) return;
  await setDoc(doc(db, "carts", getDeviceId()), {
    ownerUid: uid,
    items: [],
    updatedAt: serverTimestamp()
  });
}

export async function saveProduct(product) {
  if (!ready) return false;
  await setDoc(doc(db, "products", String(product.id)), product);
  return true;
}

export async function saveCounterparty(partner) {
  if (!ready) return false;
  await setDoc(doc(db, "counterparties", String(partner.id)), partner);
  return true;
}

export async function deleteCounterparty(id) {
  if (!ready) return false;
  await deleteDoc(doc(db, "counterparties", String(id)));
  return true;
}

export async function saveDocument(document) {
  if (!ready) return false;
  await setDoc(doc(db, "documents", String(document.id)), {
    ...document,
    status: document.status === "Проведено" ? "posted" : document.status === "Скасовано" ? "cancelled" : "draft"
  });
  return true;
}

export async function postDocument(documentId) {
  if (!ready) return false;
  await runTransaction(db, async transaction => {
    const documentRef = doc(db, "documents", String(documentId));
    const documentSnapshot = await transaction.get(documentRef);
    if (!documentSnapshot.exists()) throw new Error("Документ не знайдено.");
    const document = documentSnapshot.data();
    if (document.status !== "draft") throw new Error("Провести можна лише чернетку документа.");

    const changes = new Map();
    (document.items || []).forEach(item => {
      const productId = Number(item.productId);
      const change = document.type === "Надходження" ? Number(item.qty) : -Number(item.qty);
      changes.set(productId, (changes.get(productId) || 0) + change);
    });

    for (const [productId, change] of changes) {
      const productRef = doc(db, "products", String(productId));
      const productSnapshot = await transaction.get(productRef);
      if (!productSnapshot.exists()) throw new Error("Документ містить товар, якого немає у довіднику.");
      const product = productSnapshot.data();
      const current = Number(product.qty);
      if (!Number.isFinite(current) || current + change < 0) {
        throw new Error(`Неможливо провести: недостатній залишок товару «${product.name || "невідомий"}».`);
      }
    }

    for (const [productId, change] of changes) {
      const productRef = doc(db, "products", String(productId));
      const productSnapshot = await transaction.get(productRef);
      const product = productSnapshot.data();
      transaction.update(productRef, { qty: Number((Number(product.qty) + change).toFixed(3)) });
    }
    transaction.update(documentRef, { status: "posted", postedAt: serverTimestamp() });
  });
  return true;
}

export async function cancelDocument(documentId) {
  if (!ready) return false;
  await updateDoc(doc(db, "documents", String(documentId)), { status: "cancelled" });
  return true;
}

export async function createOrder(order) {
  if (!ready) return null;
  return runTransaction(db, async transaction => {
    const counterRef = doc(db, "meta", "counters");
    const counterSnapshot = await transaction.get(counterRef);
    const counter = counterSnapshot.exists() ? counterSnapshot.data() : {};
    const next = Number(counter.order || 0) + 1;
    const number = `ORD-${new Date().getFullYear()}-${String(next).padStart(3, "0")}`;
    const orderRef = doc(db, "orders", String(next));
    transaction.set(counterRef, { ...counter, order: next }, { merge: true });
    transaction.set(orderRef, {
      ...order,
      id: next,
      number,
      status: "new",
      creatorUid: uid,
      createdAt: serverTimestamp()
    });
    return { id: next, number };
  });
}

export async function updateOrderStatus(orderId, status) {
  if (!ready) return false;
  await updateDoc(doc(db, "orders", String(orderId)), { status: statusKeys[status] || status });
  return true;
}

export async function shipOrder(orderId, items) {
  if (!ready) return false;
  await runTransaction(db, async transaction => {
    const orderRef = doc(db, "orders", String(orderId));
    const orderSnapshot = await transaction.get(orderRef);
    if (!orderSnapshot.exists()) throw new Error("Замовлення не знайдено.");
    const order = orderSnapshot.data();
    if (order.status === "shipped") throw new Error("Замовлення вже відвантажене.");
    if (order.status !== "accepted") throw new Error("Відвантажити можна лише прийняте замовлення.");

    const required = new Map();
    items.forEach(item => required.set(Number(item.productId), (required.get(Number(item.productId)) || 0) + Number(item.qty)));
    for (const [productId, qty] of required) {
      const productRef = doc(db, "products", String(productId));
      const productSnapshot = await transaction.get(productRef);
      if (!productSnapshot.exists()) throw new Error("Товар відсутній у хмарному довіднику.");
      const product = productSnapshot.data();
      const current = Number(product.qty);
      if (!Number.isFinite(current) || current - qty < 0) {
        throw new Error(`Недостатній залишок товару «${product.name || "товар"}».`);
      }
    }
    for (const [productId, qty] of required) {
      const productRef = doc(db, "products", String(productId));
      const productSnapshot = await transaction.get(productRef);
      const product = productSnapshot.data();
      transaction.update(productRef, { qty: Number((Number(product.qty) - qty).toFixed(3)) });
    }
    transaction.update(orderRef, { status: "shipped", shippedAt: serverTimestamp() });
  });
  return true;
}

export function subscribePage(page, listener) {
  if (!ready) return () => {};
  unsubscribeAll();
  const removeStateListener = onCloudState(listener);

  subscribeCollection("products", "products", value => ({
    ...value,
    id: Number(value.id)
  }));
  if (["dashboard", "documents", "counterparties", "reports", "orders", "manage", "cart", "admin", "settings"].includes(page)) {
    subscribeCollection("counterparties", "counterparties", value => ({ ...value, id: Number(value.id) }));
  }
  if (["dashboard", "documents", "reports", "cart", "orders"].includes(page)) {
    subscribeCollection("documents", "documents", value => ({
      ...value,
      id: Number(value.id),
      party: Number(value.party),
      status: documentStatuses[value.status] || value.status
    }));
  }
  if (["orders", "cart", "checkout"].includes(page)) {
    subscribeCollection("orders", "orders", value => ({
      ...value,
      id: Number(value.id),
      status: statusNames[value.status] || value.status
    }));
  }
  if (["cart", "catalog", "orders", "dashboard", "products"].includes(page)) subscribeCarts();

  return () => {
    unsubscribeAll();
    removeStateListener();
  };
}

window.addEventListener("offline", () => {
  ready = false;
  emitStatus("local");
});
window.addEventListener("online", () => {
  if (configured) init();
});

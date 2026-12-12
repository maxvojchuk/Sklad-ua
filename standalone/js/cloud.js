import { initializeApp, deleteApp, getApp, getApps } from "firebase/app";
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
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
} from "firebase/firestore";
import {
  EmailAuthProvider,
  createUserWithEmailAndPassword,
  getAuth,
  onAuthStateChanged,
  reauthenticateWithCredential,
  sendPasswordResetEmail,
  signInAnonymously,
  signInWithEmailAndPassword,
  signOut,
  updatePassword
} from "firebase/auth";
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
let authRoleListeners = new Set();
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
    app = getApps().length ? getApp() : initializeApp(firebaseConfig);
    auth = getAuth(app);
    db = getFirestore(app);
    return new Promise(resolve => onAuthStateChanged(auth, async user => {
      try {
        if (!user) {
          const credential = await signInAnonymously(auth);
          user = credential.user;
        }
        uid = user.uid;
        const userRef = doc(db, "users", uid);
        const userSnapshot = await getDoc(userRef);
        if (user.isAnonymous) {
          if (!userSnapshot.exists()) {
            await setDoc(userRef, {
              role: "guest",
              name: "Гість",
              email: "",
              active: true
            });
          }
          sessionStorage.setItem("warehouse_session_v1", JSON.stringify({
            role: "guest",
            login: "",
            employeeId: "",
            lastActivity: Date.now()
          }));
        } else {
          if (!userSnapshot.exists()) throw new Error("Обліковий запис не знайдено в users.");
          const profile = userSnapshot.data();
          if (profile.active !== true) throw new Error("Обліковий запис вимкнено.");
          if (!["admin", "worker"].includes(profile.role)) throw new Error("Роль облікового запису не налаштована.");
          sessionStorage.setItem("warehouse_session_v1", JSON.stringify({
            role: profile.role === "admin" ? "admin" : "employee",
            login: profile.email || user.email || "",
            employeeId: profile.role === "worker" ? uid : "",
            lastActivity: Date.now()
          }));
          await seedCloud();
        }
        ready = true;
        emitStatus("cloud");
        authRoleListeners.forEach(listener => listener(user.isAnonymous ? "guest" : userSnapshot.data()?.role));
        resolve(true);
      } catch (error) {
        console.warn("Не вдалося активувати хмарну автентифікацію.", error);
        ready = false;
        emitStatus("local");
        resolve(false);
      }
    }));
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

export function getDb() {
  return db;
}

export function getUid() {
  return uid;
}

export async function saveGuestCart(items) {
  if (!ready) return;
  clearTimeout(cartTimer);
  cartTimer = setTimeout(async () => {
    await setDoc(doc(db, "carts", getDeviceId()), {
      ownerUid: uid,
      items: items.map(item => ({ productId: Number(item.productId), qty: Number(item.qty) })),
      updatedAt: serverTimestamp()
    });
  }, 500);
}

export async function clearGuestCart() {
  if (!ready) return;
  await setDoc(doc(db, "carts", getDeviceId()), {
    ownerUid: uid,
    items: [],
    updatedAt: serverTimestamp()
  });
}

export function subscribeGuestProducts(listener) {
  if (!ready) return () => {};
  return onSnapshot(collection(db, "products"), result => {
    listener(result.docs.map(item => ({ id: item.id, ...item.data() })).filter(product => product.active !== false));
  });
}

export function subscribeGuestOrder(orderId, listener) {
  if (!ready) return () => {};
  return onSnapshot(doc(db, "orders", String(orderId)), result => {
    if (!result.exists()) {
      listener(null);
      return;
    }
    listener({ id: result.id, ...result.data() });
  });
}

export function subscribeAllOrders(listener) {
  if (!ready) return () => {};
  return onSnapshot(collection(db, "orders"), result => {
    listener(result.docs.map(item => ({ id: item.id, ...item.data() })));
  });
}

export function onCloudRole(listener) {
  authRoleListeners.add(listener);
  return () => authRoleListeners.delete(listener);
}

export async function loginWithEmail(email, password, expectedRole) {
  if (!ready || !auth) throw new Error("Хмарний режим недоступний.");
  const credential = await signInWithEmailAndPassword(auth, email.trim(), password);
  const profileSnapshot = await getDoc(doc(db, "users", credential.user.uid));
  if (!profileSnapshot.exists()) {
    await signOut(auth);
    throw new Error("Обліковий запис не налаштований у users.");
  }
  const profile = profileSnapshot.data();
  if (profile.active !== true) {
    await signOut(auth);
    throw new Error("Обліковий запис вимкнено.");
  }
  const role = profile.role;
  if (expectedRole === "admin" && role !== "admin") throw new Error("Цей обліковий запис не є адміністратором.");
  if (expectedRole === "worker" && role !== "worker") throw new Error("Цей обліковий запис не є працівником.");
  uid = credential.user.uid;
  sessionStorage.setItem("warehouse_session_v1", JSON.stringify({
    role: role === "admin" ? "admin" : "employee",
    login: profile.email || credential.user.email || email,
    employeeId: role === "worker" ? uid : "",
    lastActivity: Date.now()
  }));
  authRoleListeners.forEach(listener => listener(role));
  await seedCloud();
  return role;
}

export async function logoutToGuest() {
  if (!ready || !auth) return;
  await signOut(auth);
  const credential = await signInAnonymously(auth);
  uid = credential.user.uid;
  await setDoc(doc(db, "users", uid), {
    role: "guest",
    name: "Гість",
    email: "",
    active: true
  }, { merge: true });
  sessionStorage.setItem("warehouse_session_v1", JSON.stringify({
    role: "guest",
    login: "",
    employeeId: "",
    lastActivity: Date.now()
  }));
  authRoleListeners.forEach(listener => listener("guest"));
}

export async function createWorkerAccount(name, email, password) {
  if (!ready) throw new Error("Хмарний режим недоступний.");
  const workerApp = initializeApp(firebaseConfig, `worker-${Date.now()}-${Math.random()}`);
  const workerAuth = getAuth(workerApp);
  try {
    const credential = await createUserWithEmailAndPassword(workerAuth, email.trim(), password);
    await setDoc(doc(db, "users", credential.user.uid), {
      role: "worker",
      name: name.trim(),
      email: email.trim(),
      active: true
    });
    return { uid: credential.user.uid, name: name.trim(), email: email.trim(), role: "worker", active: true };
  } finally {
    await deleteApp(workerApp);
  }
}

export async function getCloudEmployees() {
  if (!ready) return [];
  const result = await getDocs(collection(db, "users"));
  return result.docs
    .map(item => ({ uid: item.id, ...item.data() }))
    .filter(item => item.role === "worker");
}

export async function setCloudEmployeeActive(uid, active) {
  if (!ready) return;
  await updateDoc(doc(db, "users", uid), { active });
}

export async function deleteCloudEmployee(uid) {
  if (!ready) return;
  await updateDoc(doc(db, "users", uid), { active: false, deleted: true });
}

export async function sendWorkerPasswordReset(email) {
  if (!ready || !auth) throw new Error("Хмарний режим недоступний.");
  await sendPasswordResetEmail(auth, email);
}

export async function changeCloudPassword(oldPassword, newPassword) {
  if (!ready || !auth?.currentUser) throw new Error("Хмарний режим недоступний.");
  const user = auth.currentUser;
  if (!user.email) throw new Error("Обліковий запис не має email.");
  const credential = EmailAuthProvider.credential(user.email, oldPassword);
  await reauthenticateWithCredential(user, credential);
  await updatePassword(user, newPassword);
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
  if (auth?.currentUser?.isAnonymous) {
    const id = Date.now();
    const number = `ORD-${new Date().getFullYear()}-${String(id).slice(-6)}`;
    await setDoc(doc(db, "orders", String(id)), {
      ...order,
      id,
      number,
      status: "new",
      creatorUid: uid,
      createdAt: serverTimestamp()
    });
    return { id, number };
  }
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

export async function createGuestOrder(order) {
  if (!ready) throw new Error("Немає мережевого з'єднання з Firebase.");
  if (!auth?.currentUser?.isAnonymous) throw new Error("Гостьову сесію не активовано.");
  if (!Array.isArray(order.items) || order.items.length < 1 || order.items.length > 50) {
    throw new Error("Замовлення має містити від 1 до 50 позицій.");
  }
  for (const item of order.items) {
    const qty = Number(item.qty);
    const productId = Number(item.productId);
    if (!Number.isInteger(productId) || productId <= 0 || !Number.isFinite(qty) || qty <= 0 || qty > 1000000) {
      throw new Error("У замовленні є некоректна кількість або товар.");
    }
  }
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

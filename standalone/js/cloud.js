import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  addDoc,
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
import {
  getAuth,
  signInAnonymously
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import { firebaseConfig } from "./firebase-config.js";
import { createInitialState } from "./seed.js";

const statusMap = {
  new:"Нове",
  accepted:"Прийняте",
  shipped:"Відвантажене",
  cancelled:"Скасоване"
};
const reverseStatusMap = Object.fromEntries(Object.entries(statusMap).map(([key,value])=>[value,key]));

let app=null;
let db=null;
let auth=null;
let uid=null;
let configured=false;
let ready=false;
let saveTimer=null;
let subscriptions=[];
let statusListeners=new Set();
let cloudStateListeners=new Set();
let snapshotTimer=null;

const deviceKey="warehouse_device_id";
function deviceId(){
  let id=localStorage.getItem(deviceKey);
  if(!id){
    id=crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    localStorage.setItem(deviceKey,id);
  }
  return id;
}

function emitStatus(status){
  statusListeners.forEach(listener=>listener(status));
}

function emitCloudState(){
  cloudStateListeners.forEach(listener=>listener(cloudSnapshot));
}

const cloudSnapshot={
  products:[],
  counterparties:[],
  documents:[],
  orders:[],
  cloudCarts:[]
};

function isConfigured(){
  return Boolean(firebaseConfig.apiKey && firebaseConfig.authDomain && firebaseConfig.projectId && firebaseConfig.appId);
}

async function seedCloud(){
  const seed=createInitialState();
  const productsQuery=query(collection(db,"products"),limit(1));
  const existing=await getDocs(productsQuery);
  if(!existing.empty)return;

  const batch=writeBatch(db);
  seed.products.forEach(product=>{
    batch.set(doc(db,"products",String(product.id)),product);
  });
  seed.counterparties.forEach(partner=>{
    batch.set(doc(db,"counterparties",String(partner.id)),partner);
  });
  seed.documents.forEach(document=>{
    batch.set(doc(db,"documents",String(document.id)),{
      ...document,
      status:document.status==="Проведено"?"posted":document.status==="Скасовано"?"cancelled":"draft"
    });
  });
  seed.orders.forEach(order=>{
    batch.set(doc(db,"orders",String(order.id)),{
      ...order,
      status:reverseStatusMap[order.status]||"new",
      creatorUid:uid,
      createdAt:serverTimestamp()
    });
  });
  batch.set(doc(db,"meta","counters"),{order:2,document:4,product:51,counterparty:11});
  await batch.commit();
}

function subscribeCollection(name,field){
  const unsubscribe=onSnapshot(collection(db,name),snapshot=>{
    cloudSnapshot[field]=snapshot.docs.map(snapshotDoc=>({
      id:snapshotDoc.id,
      ...snapshotDoc.data()
    }));
    if(field==="orders"){
      cloudSnapshot.orders=cloudSnapshot.orders.map(order=>({
        ...order,
        status:statusMap[order.status]||order.status
      }));
    }
    if(field==="documents"){
      const documentStatusMap={posted:"Проведено",draft:"Чернетка",cancelled:"Скасовано"};
      cloudSnapshot.documents=cloudSnapshot.documents.map(document=>({
        ...document,
        status:documentStatusMap[document.status]||document.status
      }));
    }
    emitCloudState();
  },()=>emitStatus("offline"));
  subscriptions.push(unsubscribe);
}

function subscribeCarts(){
  const unsubscribe=onSnapshot(collection(db,"carts"),snapshot=>{
    cloudSnapshot.cloudCarts=snapshot.docs.map(snapshotDoc=>{
      const data=snapshotDoc.data();
      return {deviceId:snapshotDoc.id,...data};
    }).filter(cart=>Array.isArray(cart.items)&&cart.items.length);
    emitCloudState();
  },()=>emitStatus("offline"));
  subscriptions.push(unsubscribe);
}

export async function init(){
  configured=isConfigured();
  if(!configured||typeof navigator==="undefined"||!navigator.onLine){
    emitStatus("local");
    return false;
  }
  try{
    app=initializeApp(firebaseConfig);
    auth=getAuth(app);
    db=getFirestore(app);
    const credential=await signInAnonymously(auth);
    uid=credential.user.uid;
    ready=true;
    await seedCloud();
    emitStatus("cloud");
    return true;
  }catch(error){
    console.warn("Firebase недоступний, увімкнено локальний режим.",error);
    ready=false;
    emitStatus("local");
    return false;
  }
}

export function onStatus(listener){
  statusListeners.add(listener);
  listener(ready?"cloud":configured?"local":"local");
  return ()=>statusListeners.delete(listener);
}

export function onCloudState(listener){
  cloudStateListeners.add(listener);
  if(cloudSnapshot.products.length||cloudSnapshot.orders.length||cloudSnapshot.cloudCarts.length)listener(cloudSnapshot);
  return ()=>cloudStateListeners.delete(listener);
}

export function getDeviceId(){
  return deviceId();
}

export function isReady(){
  return ready;
}

export async function saveCart(items){
  if(!ready)return;
  clearTimeout(saveTimer);
  saveTimer=setTimeout(async()=>{
    try{
      await setDoc(doc(db,"carts",deviceId()),{
        items:items.map(item=>({productId:Number(item.productId),qty:Number(item.qty)})),
        ownerUid:uid,
        updatedAt:serverTimestamp()
      });
    }catch(error){
      console.warn("Не вдалося зберегти кошик у хмарі.",error);
      emitStatus("offline");
    }
  },500);
}

export async function clearCart(){
  if(!ready)return;
  await setDoc(doc(db,"carts",deviceId()),{
    items:[],
    ownerUid:uid,
    updatedAt:serverTimestamp()
  });
}

export async function saveSnapshot(state){
  if(!ready)return;
  clearTimeout(snapshotTimer);
  snapshotTimer=setTimeout(async()=>{
    try{
      const batch=writeBatch(db);
      state.products.forEach(product=>batch.set(doc(db,"products",String(product.id)),product));
      state.counterparties.forEach(partner=>batch.set(doc(db,"counterparties",String(partner.id)),partner));
      state.documents.forEach(document=>batch.set(doc(db,"documents",String(document.id)),{
        ...document,
        status:document.status==="Проведено"?"posted":document.status==="Скасовано"?"cancelled":"draft"
      }));
      state.orders.forEach(order=>batch.set(doc(db,"orders",String(order.id)),{
        ...order,
        status:reverseStatusMap[order.status]||order.status,
        creatorUid:uid,
        createdAt:order.createdAt||serverTimestamp()
      }));
      await batch.commit();
      await saveCart(state.cart);
    }catch(error){
      console.warn("Не вдалося синхронізувати дані.",error);
      emitStatus("offline");
    }
  },500);
}

export async function createOrder(order){
  if(!ready)return null;
  return runTransaction(db,async transaction=>{
    const counterRef=doc(db,"meta","counters");
    const counterSnapshot=await transaction.get(counterRef);
    const counter=counterSnapshot.exists()?counterSnapshot.data():{order:1};
    const next=Number(counter.order||1)+1;
    const id=next;
    const number=`ORD-${new Date().getFullYear()}-${String(id).padStart(3,"0")}`;
    const ref=doc(db,"orders",String(id));
    transaction.set(counterRef,{...counter,order:next},{merge:true});
    transaction.set(ref,{
      ...order,id,number,status:"new",creatorUid:uid,createdAt:serverTimestamp()
    });
    return {id,number};
  });
}

export async function updateOrderStatus(orderId,status){
  if(!ready)return false;
  const english=reverseStatusMap[status]||status;
  await updateDoc(doc(db,"orders",String(orderId)),{status:english});
  return true;
}

export async function shipOrder(orderId,items){
  if(!ready)return false;
  try{
    await runTransaction(db,async transaction=>{
      const orderRef=doc(db,"orders",String(orderId));
      const orderSnapshot=await transaction.get(orderRef);
      if(!orderSnapshot.exists())throw new Error("Замовлення не знайдено.");
      const order=orderSnapshot.data();
      if(order.status==="shipped")throw new Error("Замовлення вже відвантажене.");

      const required=new Map();
      items.forEach(item=>required.set(Number(item.productId),(required.get(Number(item.productId))||0)+Number(item.qty)));
      for(const [productId,qty] of required){
        const productRef=doc(db,"products",String(productId));
        const productSnapshot=await transaction.get(productRef);
        if(!productSnapshot.exists())throw new Error("Товар відсутній у хмарному довіднику.");
        const product=productSnapshot.data();
        const current=Number(product.qty);
        if(!Number.isFinite(current)||current-qty<0)throw new Error(`Недостатній залишок товару «${product.name||"товар"}».`);
        transaction.update(productRef,{qty:Number((current-qty).toFixed(3))});
      }
      transaction.update(orderRef,{status:"shipped",shippedAt:serverTimestamp()});
    });
    return true;
  }catch(error){
    console.warn(error);
    throw error;
  }
}

export function subscribePage(page,listener){
  if(!ready)return ()=>{};
  unsubscribeAll();
  const unsubscribeState=onCloudState(listener);
  if(["dashboard","catalog","products","documents","counterparties","scanner","manage","reports","admin","cart","orders","settings"].includes(page)){
    subscribeCollection("products","products");
  }
  if(["dashboard","documents","counterparties","reports","orders","manage","cart","admin","settings"].includes(page)){
    subscribeCollection("counterparties","counterparties");
  }
  if(["dashboard","documents","reports","cart","orders"].includes(page)){
    subscribeCollection("documents","documents");
  }
  if(["orders","cart","checkout"].includes(page)){
    subscribeCollection("orders","orders");
  }
  if(["cart","catalog","orders","dashboard","products"].includes(page)){
    subscribeCarts();
  }
  return ()=>{unsubscribeAll();unsubscribeState();};
}

export function unsubscribeAll(){
  subscriptions.forEach(unsubscribe=>unsubscribe());
  subscriptions=[];
}

if(typeof window !== "undefined"){
  window.addEventListener("offline",()=>emitStatus("local"));
  window.addEventListener("online",()=>{if(configured) init();});
}

import * as Cloud from "./cloud.js";
import * as Auth from "./auth.js";
import { createInitialState, seedCategories as categories } from "./seed.js";

(() => {
  "use strict";
  const KEY = "warehouse_local_v1";
  const initialState = createInitialState;
  function normalizeState(data){
    if(!data||!Array.isArray(data.products)||!Array.isArray(data.documents)||!Array.isArray(data.orders)||!Array.isArray(data.counterparties))throw new Error("Непідтримуваний формат локальних даних");
    const defaults=initialState();
    const products=data.products;
    const savedNext=data.next||{};
    return {...defaults,...data,
      role:["admin","employee","guest"].includes(data.role)?data.role:"admin",
      categories:[...new Set([...(Array.isArray(data.categories)?data.categories:categories),...products.map(p=>p.category)].filter(name=>typeof name==="string"&&name.trim()))],
      products,
      documents:data.documents,
      orders:data.orders,
      counterparties:data.counterparties,
      cart:Array.isArray(data.cart)?data.cart.filter(item=>products.some(p=>p.id===Number(item.productId))&&Number.isFinite(Number(item.qty))&&Number(item.qty)>0).map(item=>({productId:Number(item.productId),qty:Number(item.qty)})):[],
      cloudCarts:Array.isArray(data.cloudCarts)?data.cloudCarts:[],
      scanQueue:Array.isArray(data.scanQueue)?data.scanQueue.filter(item=>typeof item.barcode==="string"&&Number(item.qty)>0).map(item=>({barcode:item.barcode,productId:item.productId?Number(item.productId):null,qty:Number(item.qty)})):[],
      audit:Array.isArray(data.audit)?data.audit.slice(-500):[],
      next:{
        product:Math.max(Math.max(0,...products.map(p=>Number(p.id)||0))+1,Number(savedNext.product)||0),
        counterparty:Math.max(Math.max(0,...data.counterparties.map(p=>Number(p.id)||0))+1,Number(savedNext.counterparty)||0),
        document:Math.max(Math.max(0,...data.documents.map(d=>Number(d.id)||0))+1,Number(savedNext.document)||0),
        order:Math.max(Math.max(0,...data.orders.map(o=>Number(o.id)||0))+1,Number(savedNext.order)||0)
      }
    };
  }
  let state;
  try { const saved=localStorage.getItem(KEY); state=normalizeState(saved?JSON.parse(saved):initialState()); }
  catch(e){ state=initialState(); setTimeout(()=>toast("Не вдалося прочитати локальне сховище. Працюємо з демоданими до перезавантаження.",true),100); }
  state.role=Auth.getRole();
  let currentPage=Auth.getRole()=="guest"?"catalog":"dashboard", cloudSubscribedPage="", cloudPageUnsubscribe=()=>{}, productFilter={q:"",category:"",stock:""}, catalogFilter={q:"",category:"",availability:"",sort:"name",page:1}, orderFilter="Усі", orderSearch="", pendingDocumentItems=[],pendingFromScanner=false,scannerStream=null,scannerTimer=null,toastTimer=null;
  let seenCloudOrderIds=new Set(), cloudOrdersInitialized=false;
  const app=document.getElementById("app"), overlay=document.getElementById("overlay");
  const esc = s => String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const money = n => new Intl.NumberFormat("uk-UA",{style:"currency",currency:"UAH",maximumFractionDigits:2}).format(Number(n)||0);
  const number = n => new Intl.NumberFormat("uk-UA",{maximumFractionDigits:3}).format(Number(n)||0);
  const date = d => new Intl.DateTimeFormat("uk-UA",{day:"2-digit",month:"short",year:"numeric"}).format(d?.toDate?d.toDate():new Date(d));
  const product = id => state.products.find(p=>p.id===Number(id));
  const party = id => state.counterparties.find(p=>p.id===Number(id));
  const persist = () => {
    try {
      localStorage.setItem(KEY,JSON.stringify(state));
      document.getElementById("save-status").textContent="Зміни збережено автоматично";
      Cloud.saveCart(state.cart);
    } catch(e){ toast("Не вдалося зберегти дані у браузері.",true); }
  };
  Cloud.onStatus(status=>{
    const label=document.querySelector(".top-right .local-tag");
    if(label)label.textContent=status==="cloud"?"● Підключено до хмари":"● Локальний режим";
    if(status==="cloud")draw();
  });
  const recordAudit = (action,detail) => {state.audit.push({date:new Date().toISOString(),action,detail});state.audit=state.audit.slice(-500)};
  const toast = (text,error=false) => {
    const root=document.getElementById("toast-root");
    if(toastTimer)clearTimeout(toastTimer);
    root.innerHTML=`<div class="toast${error?" toast-error":""}" role="${error?"alert":"status"}" aria-atomic="true">${esc(text)}</div>`;
    toastTimer=setTimeout(()=>{root.innerHTML="";toastTimer=null},3200);
  };
  function playNewOrderSignal(){
    try{
      const context=new (window.AudioContext||window.webkitAudioContext)();
      const oscillator=context.createOscillator(),gain=context.createGain();
      oscillator.frequency.value=880;gain.gain.value=.05;
      oscillator.connect(gain);gain.connect(context.destination);
      oscillator.start();setTimeout(()=>{oscillator.stop();context.close()},180);
    }catch{}
  }
  function notifyNewOrder(order){
    playNewOrderSignal();
    if("Notification" in window&&Notification.permission==="granted"){
      new Notification("Нове замовлення",{
        body:`${order.number||"Замовлення"} · ${order.name||"Клієнт"}`
      });
    }
  }
  const pageTitles={dashboard:"Огляд",catalog:"Каталог",products:"Товари та залишки",cart:"Кошик",documents:"Рух товару",orders:"Замовлення",counterparties:"Контрагенти",scanner:"Сканер",manage:"Керування даними",reports:"Звіти",admin:"Локальне адміністрування",settings:"Налаштування"};
  const roleNames={admin:"Адміністратор",employee:"Працівник",guest:"Гість"};
  const rolePages={
    admin:Object.keys(pageTitles),
    employee:["dashboard","catalog","products","cart","documents","orders","counterparties","scanner","reports"],
    guest:["catalog","cart"]
  };
  const adminOnlyActions=new Set(["edit-category","delete-category","backup","import-backup","reset","export-audit"]);
  const guestActions=new Set(["close-modal","view-product","add-to-cart","remove-cart-item","clear-cart","catalog-page"]);
  const canVisitPage=page=>rolePages[state.role].includes(page);
  const canUseAction=action=>state.role==="admin"||state.role==="employee"&&!adminOnlyActions.has(action)||state.role==="guest"&&guestActions.has(action);
  const stockValue=()=>state.products.reduce((s,p)=>s+p.qty*p.price,0);
  const totalUnits=()=>state.products.reduce((s,p)=>s+p.qty,0);
  const lowProducts=()=>state.products.filter(p=>p.active&&p.qty<=p.min);
  const cartTotal=()=>state.cart.reduce((total,item)=>{const p=product(item.productId);return total+(p?p.price*item.qty:0)},0);
  const cartCount=()=>state.cart.reduce((total,item)=>total+item.qty,0);
  function addToCart(id,qty=null){
    const p=product(id);
    if(!p||!p.active||p.qty<=0){toast("Цей товар наразі недоступний.",true);return}
    const amount=qty===null?Math.min(1,p.qty):Number(qty);
    if(!Number.isFinite(amount)||amount<=0){toast("Вкажіть коректну кількість.",true);return}
    const existing=state.cart.find(item=>item.productId===p.id);
    if((existing?.qty||0)+amount>p.qty){toast(`На складі доступно ${number(p.qty)} ${p.unit}.`,true);return}
    if(existing)existing.qty=Number((existing.qty+amount).toFixed(3));
    else state.cart.push({productId:p.id,qty:amount});
    persist();draw();toast(`${p.name} додано до кошика.`);
  }
  const categoryOptions=(selected="")=>state.categories.map(c=>`<option ${c===selected?"selected":""} value="${esc(c)}">${esc(c)}</option>`).join("");
  function badge(text,type="gray"){return `<span class="badge badge-${type}">${esc(text)}</span>`}
  function pageHead(title,sub,action=""){return `<div class="page-head"><div><h1>${title}</h1><p>${sub}</p></div>${action}</div>`}
  const secondaryColumns=new Set(["Категорія","Штрихкод","Мінімум","Контакти","ЄДРПОУ / ІПН","Адреса","Позицій","Дата"]);
  function addTableLabels(root){
    root.querySelectorAll("table").forEach(table=>{
      const labels=[...table.querySelectorAll("thead th")].map(th=>th.textContent.trim());
      labels.forEach((label,index)=>{
        if(secondaryColumns.has(label))table.querySelectorAll(`thead th:nth-child(${index+1})`).forEach(cell=>cell.dataset.secondary="true");
      });
      table.querySelectorAll("tbody tr").forEach(row=>[...row.cells].forEach((cell,index)=>{
        if(cell.colSpan>1)return;
        const label=labels[index];
        if(!label)return;
        cell.dataset.label=label;
        if(secondaryColumns.has(label))cell.dataset.secondary="true";
      }));
    });
  }
  function closeMenu(){
    document.getElementById("sidebar").classList.remove("open");
    const toggle=document.getElementById("menuToggle");
    toggle.setAttribute("aria-expanded","false");
    toggle.setAttribute("aria-label","Відкрити меню");
  }
  function draw(){
    state.role=Auth.getRole();
    if(!canVisitPage(currentPage)&&currentPage==="dashboard"&&state.role==="guest")currentPage="catalog";
    if(cloudSubscribedPage!==currentPage){
      cloudPageUnsubscribe();
      cloudSubscribedPage=currentPage;
      cloudPageUnsubscribe=Cloud.subscribePage(currentPage, snapshot=>{
        const products=snapshot.products.length?snapshot.products.map(product=>({...product,id:Number(product.id)})):state.products;
        const counterparties=snapshot.counterparties.length?snapshot.counterparties.map(partner=>({...partner,id:Number(partner.id)})):state.counterparties;
        const documents=snapshot.documents.length?snapshot.documents.map(document=>({...document,id:Number(document.id),party:Number(document.party)})):state.documents;
        const orders=snapshot.orders.length?snapshot.orders.map(order=>({...order,id:Number(order.id)})):state.orders;
        if((state.role==="employee"||state.role==="admin")&&snapshot.orders.length){
          const currentIds=new Set(snapshot.orders.map(order=>String(order.id)));
          if(cloudOrdersInitialized){
            snapshot.orders.forEach(order=>{
              const id=String(order.id);
              if(!seenCloudOrderIds.has(id)&&(order.status==="new"||order.status==="Нове")){
                notifyNewOrder(order);
              }
            });
          }
          seenCloudOrderIds=currentIds;
          cloudOrdersInitialized=true;
        }
        state=normalizeState({...state,products,counterparties,documents,orders,cloudCarts:snapshot.cloudCarts||[]});
        draw();
      });
    }
    document.getElementById("crumb").textContent=pageTitles[currentPage];
    const roleBadge=document.querySelector(".top-right .role-badge");
    if(roleBadge)roleBadge.textContent=roleNames[state.role];
    const authButton=document.getElementById("authButton");
    if(authButton){
      authButton.textContent=state.role==="guest"?"Увійти":"Вийти";
      authButton.setAttribute("aria-label",state.role==="guest"?"Увійти до системи":"Вийти з системи");
    }
    const cartCountEl=document.getElementById("cartCount");
    cartCountEl.textContent=number(cartCount());
    cartCountEl.setAttribute("aria-label",`${number(cartCount())} товарів у кошику`);
    const newOrderCount=(state.orders||[]).filter(order=>order.status==="Нове"||order.status==="new").length;
    const orderCountEl=document.getElementById("orderCount");
    if(orderCountEl){
      orderCountEl.textContent=number(newOrderCount);
      orderCountEl.hidden=newOrderCount===0;
    }
    document.querySelectorAll("#navigation [data-page]").forEach(b=>{
      b.hidden=!canVisitPage(b.dataset.page);
      const active=b.dataset.page===currentPage;
      b.classList.toggle("active",active);
      if(active)b.setAttribute("aria-current","page");
      else b.removeAttribute("aria-current");
    });
    const more=document.querySelector(".nav-more");
    const activeMore=[...more.querySelectorAll("[data-page]")].some(button=>button.dataset.page===currentPage);
    more.hidden=!more.querySelector("[data-page]:not([hidden])");
    more.classList.toggle("has-active",activeMore);
    if(currentPage!=="scanner")stopCamera();
    if(!canVisitPage(currentPage)){
      app.innerHTML=`${pageHead("Доступ заборонено","Цей розділ недоступний для поточної ролі.")}<div class="panel empty"><p>Увійдіть з обліковим записом із потрібними правами.</p><button type="button" class="btn btn-primary" data-action="open-login">Увійти</button></div>`;
    }else{
      app.innerHTML=({dashboard:dashboardPage,catalog:catalogPage,products:productsPage,cart:cartPage,documents:documentsPage,orders:ordersPage,counterparties:counterpartiesPage,scanner:scannerPage,manage:managePage,reports:reportsPage,admin:adminPage,settings:settingsPage}[currentPage])();
    }
    app.querySelectorAll("[data-action]").forEach(button=>{if(!canUseAction(button.dataset.action))button.hidden=true});
    addTableLabels(app);
  }
  function catalogPage(){
    const query=catalogFilter.q.trim().toLocaleLowerCase("uk");
    const list=state.products.filter(p=>p.active&&(!query||p.name.toLocaleLowerCase("uk").includes(query)||p.barcode.includes(query))&&(!catalogFilter.category||p.category===catalogFilter.category)&&(!catalogFilter.availability||(catalogFilter.availability==="available"?p.qty>0:p.qty<=0)));
    const sort=catalogFilter.sort;
    list.sort((a,b)=>sort==="price-asc"?a.price-b.price:sort==="price-desc"?b.price-a.price:sort==="stock"?b.qty-a.qty:a.name.localeCompare(b.name,"uk"));
    const pageSize=12,pageCount=Math.max(1,Math.ceil(list.length/pageSize));
    catalogFilter.page=Math.min(catalogFilter.page,pageCount);
    const pageItems=list.slice((catalogFilter.page-1)*pageSize,catalogFilter.page*pageSize);
    return `${pageHead("Каталог товарів","Обирайте товари зі складського асортименту та додавайте їх до замовлення.",`<button class="btn" data-nav="cart">Перейти до кошика (${number(cartCount())})</button>`)}
      <div class="panel">
        <div class="catalog-toolbar">
          <input class="field" id="catalogSearch" type="search" placeholder="Назва або штрихкод…" value="${esc(catalogFilter.q)}" aria-label="Пошук у каталозі">
          <select class="field" id="catalogCategoryFilter" aria-label="Фільтр за категорією"><option value="">Усі категорії</option>${categoryOptions(catalogFilter.category)}</select>
          <select class="field" id="catalogAvailability" aria-label="Фільтр наявності"><option value="" ${!catalogFilter.availability?"selected":""}>Будь-яка наявність</option><option value="available" ${catalogFilter.availability==="available"?"selected":""}>Є на складі</option><option value="out" ${catalogFilter.availability==="out"?"selected":""}>Немає на складі</option></select>
          <select class="field" id="catalogSort" aria-label="Сортування"><option value="name" ${sort==="name"?"selected":""}>За назвою</option><option value="price-asc" ${sort==="price-asc"?"selected":""}>Спочатку дешевші</option><option value="price-desc" ${sort==="price-desc"?"selected":""}>Спочатку дорожчі</option><option value="stock" ${sort==="stock"?"selected":""}>За залишком</option></select>
        </div>
        <p class="summary-row">Знайдено товарів: <strong>${list.length}</strong></p>
        ${list.length?`<div class="catalog-grid">${pageItems.map(p=>`<article class="product-card">
          <div class="product-card-body">
            <div class="product-card-meta"><span>${esc(p.category)}</span><span class="barcode-number">${esc(p.barcode)}</span></div>
            <h2>${esc(p.name)}</h2>
            <div class="product-card-meta"><span>${esc(p.unit)}</span><span>${p.qty>0?badge(`У наявності: ${number(p.qty)} ${esc(p.unit)}`,"green"):badge("Немає в наявності","gray")}</span></div>
            <div class="product-card-price">${money(p.price)}</div>
          </div>
          <div class="product-card-footer">
            <button type="button" class="btn" data-action="view-product" data-id="${p.id}">Деталі</button>
            <button type="button" class="btn btn-primary" data-action="add-to-cart" data-id="${p.id}" ${p.qty<=0?"disabled":""}>До кошика</button>
          </div>
        </article>`).join("")}</div>
        <nav class="pagination" aria-label="Сторінки каталогу"><button class="btn btn-small" data-action="catalog-page" data-page-index="${Math.max(1,catalogFilter.page-1)}" ${catalogFilter.page<=1?"disabled":""}>← Назад</button><span>Сторінка ${catalogFilter.page} з ${pageCount}</span><button class="btn btn-small" data-action="catalog-page" data-page-index="${Math.min(pageCount,catalogFilter.page+1)}" ${catalogFilter.page>=pageCount?"disabled":""}>Далі →</button></nav>`:`<div class="empty">Товарів за вибраними умовами не знайдено.</div>`}
      </div>`;
  }
  function cartPage(){
    const items=state.cart.map(item=>({item,p:product(item.productId)})).filter(entry=>entry.p);
    const otherCarts=(state.role==="admin"||state.role==="employee")?state.cloudCarts:[];
    const otherCartsMarkup=otherCarts.length?`<section class="panel"><div class="panel-head"><div><h2 class="panel-title">Активні кошики пристроїв</h2><p class="panel-sub">Оновлюється в реальному часі через хмарне сховище</p></div></div><div class="table-wrap"><table><thead><tr><th>Пристрій</th><th>Позицій</th><th>Сума</th></tr></thead><tbody>${otherCarts.map(cart=>{const total=cart.items.reduce((sum,item)=>{const p=product(item.productId);return sum+(p?p.price*item.qty:0)},0);return `<tr><td>${esc(cart.deviceId.slice(0,8))}</td><td>${cart.items.length}</td><td>${money(total)}</td></tr>`}).join("")}</tbody></table></div></section>`:"";
    if(!items.length)return `${pageHead("Кошик","Товари, які ви обрали для замовлення.",`<button class="btn btn-primary" data-nav="catalog">Перейти до каталогу</button>`)}<div class="panel empty">Кошик порожній. Додайте товари з каталогу, щоб оформити замовлення.</div>${otherCartsMarkup}`;
    return `${pageHead("Кошик","Перевірте кількість і залишок товарів перед оформленням.",`<button class="btn" data-action="clear-cart">Очистити кошик</button>`)}
      <div class="cart-layout">
        <section class="panel" aria-label="Товари у кошику">
          <div class="table-wrap"><table><thead><tr><th>Товар</th><th>Ціна</th><th>Доступно</th><th>Кількість</th><th>Сума</th><th>Дія</th></tr></thead><tbody>
          ${items.map(({item,p})=>`<tr>
            <td class="product-name">${esc(p.name)}<div class="muted">${esc(p.barcode)}</div></td>
            <td>${money(p.price)}</td><td>${number(p.qty)} ${esc(p.unit)}</td>
            <td><input class="field cart-quantity" type="number" min="0.001" max="${p.qty}" step="0.001" value="${item.qty}" data-cart-qty="${p.id}" aria-label="Кількість: ${esc(p.name)}"></td>
            <td>${money(item.qty*p.price)}</td>
            <td><button type="button" class="btn btn-small btn-danger" data-action="remove-cart-item" data-id="${p.id}" aria-label="Видалити ${esc(p.name)}">Видалити</button></td>
          </tr>`).join("")}</tbody></table></div>
          <p class="summary-row">У кошику позицій: <strong>${items.length}</strong></p>
        </section>
        <section class="panel cart-summary">
          <h2 class="panel-title">Оформлення замовлення</h2>
          <form id="checkoutForm">
            <div class="form-grid">
              <div class="form-group full"><label for="checkoutName">Ім’я та прізвище *</label><input id="checkoutName" name="name" required maxlength="190" autocomplete="name"></div>
              <div class="form-group full"><label for="checkoutEmail">Електронна пошта *</label><input id="checkoutEmail" name="email" type="email" required maxlength="190" autocomplete="email"></div>
              <div class="form-group full"><label for="checkoutPhone">Телефон</label><input id="checkoutPhone" name="phone" type="tel" maxlength="40" autocomplete="tel"></div>
              <div class="form-group full"><label for="checkoutNote">Примітка</label><textarea id="checkoutNote" name="note" maxlength="2000"></textarea></div>
            </div>
            <div class="cart-total"><span>Разом</span><strong>${money(cartTotal())}</strong></div>
            <button class="btn btn-primary" id="checkoutSubmit" type="submit">Оформити замовлення</button>
          </form>
        </section>
      </div>${otherCartsMarkup}`;
  }
  function showProductDetails(id){
    const p=product(id);
    if(!p)return;
    showModal(esc(p.name),`<div class="summary-row"><span>Категорія</span><strong>${esc(p.category)}</strong></div>
      <p class="barcode-number">${esc(p.barcode)}</p><p>${esc(p.unit)} · ${p.qty>0?`Доступно ${number(p.qty)}`:"Немає в наявності"}</p>
      <p class="cart-total"><span>Ціна</span><strong>${money(p.price)}</strong></p>`,"Закрити");
    overlay.querySelector(".modal-foot").innerHTML=`<button type="button" class="btn" data-action="close-modal">Закрити</button><button type="button" class="btn btn-primary" data-action="add-to-cart" data-id="${p.id}" ${p.qty<=0?"disabled":""}>До кошика</button>`;
    overlay.querySelector("#modalForm").addEventListener("submit",event=>event.preventDefault());
  }
  function showOrderDetails(id){
    const order=state.orders.find(item=>item.id===Number(id));
    if(!order)return;
    const total=order.items.reduce((sum,item)=>sum+item.qty*item.price,0);
    showModal(`Замовлення ${esc(order.number)}`,`<p>${badge(order.status,order.status==="Відвантажене"?"green":order.status==="Скасоване"?"gray":order.status==="Прийняте"?"blue":"amber")} · ${date(order.date)}</p>
      <p><strong>${esc(order.name)}</strong><br>${esc(order.email)}${order.phone?`<br>${esc(order.phone)}`:""}</p>
      ${order.note?`<p>${esc(order.note)}</p>`:""}
      <div class="table-wrap"><table><thead><tr><th>Товар</th><th>Кількість</th><th>Ціна</th><th>Сума</th></tr></thead><tbody>${order.items.map(item=>{const p=product(item.productId);return `<tr><td>${esc(p?.name||item.productName||"Видалений товар")}</td><td>${number(item.qty)}</td><td>${money(item.price)}</td><td>${money(item.qty*item.price)}</td></tr>`}).join("")}</tbody></table></div>
      <p class="cart-total"><span>Разом</span><strong>${money(total)}</strong></p>`,"Закрити");
    overlay.querySelector(".modal-foot").innerHTML=`<button type="button" class="btn" data-action="close-modal">Закрити</button><button type="button" class="btn btn-primary" data-action="print-order" data-id="${order.id}">Друк</button>`;
    overlay.querySelector("#modalForm").addEventListener("submit",event=>{event.preventDefault();closeModal()});
  }
  function printOrder(id){
    const order=state.orders.find(item=>item.id===Number(id));
    if(!order)return;
    const total=order.items.reduce((sum,item)=>sum+item.qty*item.price,0);
    const area=document.getElementById("printArea");
    area.innerHTML=`<h1>Замовлення ${esc(order.number)}</h1><p><strong>Статус:</strong> ${esc(order.status)} · <strong>Дата:</strong> ${date(order.date||order.createdAt?.toDate?.()||new Date())}</p>
      <p><strong>Клієнт:</strong> ${esc(order.name)}<br><strong>Телефон:</strong> ${esc(order.phone||"—")}<br><strong>Email:</strong> ${esc(order.email||"—")}</p>
      ${order.note?`<p><strong>Коментар:</strong> ${esc(order.note)}</p>`:""}
      <table><thead><tr><th>Товар</th><th>Кількість</th><th>Ціна</th><th>Сума</th></tr></thead><tbody>${order.items.map(item=>{const p=product(item.productId);return `<tr><td>${esc(p?.name||item.productName||"Товар")}</td><td>${number(item.qty)}</td><td>${money(item.price)}</td><td>${money(item.qty*item.price)}</td></tr>`}).join("")}</tbody><tfoot><tr><th colspan="3">Разом</th><th>${money(total)}</th></tr></tfoot></table>`;
    window.print();
  }
  function dashboardPage(){
    const categoriesStock=state.categories.map(c=>({name:c,qty:state.products.filter(p=>p.category===c).reduce((s,p)=>s+p.qty,0)})).sort((a,b)=>b.qty-a.qty);
    const max=Math.max(1,...categoriesStock.map(c=>c.qty));
    const recent=[...state.documents].sort((a,b)=>new Date(b.date)-new Date(a.date)).slice(0,5);
    return `${pageHead("Огляд складу","Поточний стан запасів і останні складські операції.",`<button class="btn btn-primary" data-action="new-document">＋ Нова операція</button>`)}
      <div class="metrics">
        <div class="metric"><div class="metric-top">Активні товари <span class="metric-icon">▤</span></div><div class="metric-value">${state.products.filter(p=>p.active).length}</div><div class="metric-note">У ${new Set(state.products.map(p=>p.category)).size} товарних категоріях</div></div>
        <div class="metric"><div class="metric-top">Одиниць на складі <span class="metric-icon">▦</span></div><div class="metric-value">${number(totalUnits())}</div><div class="metric-note">Сумарний фактичний залишок</div></div>
        <div class="metric"><div class="metric-top">Вартість запасів <span class="metric-icon">₴</span></div><div class="metric-value">${money(stockValue())}</div><div class="metric-note">За обліковими цінами товарів</div></div>
        <div class="metric"><div class="metric-top">Потрібно поповнити <span class="metric-icon">!</span></div><div class="metric-value">${lowProducts().length}</div><div class="metric-note">Товарів на мінімальному залишку</div></div>
      </div>
      <div class="grid-2">
        <div class="panel"><div class="panel-head"><div><h2 class="panel-title">Залишки за категоріями</h2><p class="panel-sub">Кількість одиниць товару на складі</p></div></div><div class="bar-list">${categoriesStock.map(c=>`<div class="bar-row"><span class="bar-label">${esc(c.name)}</span><div class="bar-track"><div class="bar-fill" style="width:${Math.max(3,Math.round(c.qty/max*100))}%"></div></div><span class="bar-value">${number(c.qty)}</span></div>`).join("")}</div></div>
        <div class="panel"><div class="panel-head"><div><h2 class="panel-title">Потрібно поповнити</h2><p class="panel-sub">Товари, залишок яких не перевищує мінімум</p></div><button class="btn btn-small" data-nav="products">Усі товари</button></div>
          ${lowProducts().length?`<div class="table-wrap"><table><thead><tr><th>Товар</th><th>Залишок</th></tr></thead><tbody>${lowProducts().slice(0,6).map(p=>`<tr><td class="product-name">${esc(p.name)}</td><td>${badge(`${number(p.qty)} ${esc(p.unit)}`,"amber")}</td></tr>`).join("")}</tbody></table></div>`:`<div class="empty">Усі залишки в нормі</div>`}
        </div>
      </div>
      <div class="panel"><div class="panel-head"><div><h2 class="panel-title">Останні складські операції</h2><p class="panel-sub">Надходження та видача товарів</p></div><button class="btn btn-small" data-nav="documents">Усі операції</button></div>
        ${recent.length?`<div class="table-wrap"><table><thead><tr><th>Документ</th><th>Тип</th><th>Контрагент</th><th>Дата</th><th>Стан</th></tr></thead><tbody>${recent.map(d=>`<tr><td class="product-name">${esc(d.number)}</td><td>${d.type==="Надходження"?badge(d.type,"green"):badge(d.type,"blue")}</td><td>${esc(party(d.party)?.name||"—")}</td><td>${date(d.date)}</td><td>${badge(d.status,d.status==="Проведено"?"green":"amber")}</td></tr>`).join("")}</tbody></table></div>`:`<div class="empty">Операцій поки немає</div>`}
      </div>`;
  }
  function productsPage(){
    const list=state.products.filter(p=>{
      const q=productFilter.q.toLocaleLowerCase("uk");
      return (!q||p.name.toLocaleLowerCase("uk").includes(q)||p.barcode.includes(q))&&(!productFilter.category||p.category===productFilter.category)&&(!productFilter.stock||(productFilter.stock==="low"?p.qty<=p.min:p.qty>p.min));
    }).sort((a,b)=>a.name.localeCompare(b.name,"uk"));
    return `${pageHead("Товари та залишки","Каталог товарів, штрихкоди, ціни та контроль складських запасів.",`<button class="btn btn-primary" data-action="edit-product">＋ Додати товар</button>`)}
      <div class="panel"><div class="toolbar"><input class="field search" id="productSearch" placeholder="Пошук за назвою або штрихкодом…" value="${esc(productFilter.q)}"><select class="field" id="categoryFilter"><option value="">Усі категорії</option>${categoryOptions(productFilter.category)}</select><select class="field" id="stockFilter"><option value="">Усі залишки</option><option value="low" ${productFilter.stock==="low"?"selected":""}>Потрібно поповнити</option><option value="ok" ${productFilter.stock==="ok"?"selected":""}>Достатній запас</option></select><span class="summary-row">Знайдено: <strong>${list.length}</strong></span></div>
      <div class="table-wrap"><table><thead><tr><th>Товар</th><th>Категорія</th><th>Штрихкод</th><th>Ціна</th><th>Залишок</th><th>Мінімум</th><th>Стан</th><th>Дії</th></tr></thead><tbody>${list.map(p=>`<tr><td><div class="table-product"><span class="product-dot">${esc(p.name.slice(0,1))}</span><div><div class="product-name">${esc(p.name)}</div><div class="muted" style="font-size:10px">${esc(p.unit)}</div></div></div></td><td>${esc(p.category)}</td><td>${esc(p.barcode)}</td><td>${money(p.price)}</td><td><strong>${number(p.qty)}</strong> ${esc(p.unit)}</td><td>${number(p.min)} ${esc(p.unit)}</td><td>${!p.active?badge("Неактивний","gray"):p.qty<=p.min?badge("Мало","amber"):badge("У нормі","green")}</td><td><div class="row-actions"><button class="btn btn-small" data-action="print-label" data-id="${p.id}">Етикетка</button><button class="btn btn-small" data-action="edit-product" data-id="${p.id}">Змінити</button></div></td></tr>`).join("")||`<tr><td colspan="8" class="empty">За вашим запитом нічого не знайдено</td></tr>`}</tbody></table></div></div>`;
  }
  function documentsPage(){
    const docs=[...state.documents].sort((a,b)=>new Date(b.date)-new Date(a.date));
    return `${pageHead("Рух товару","Надходження, видаток і журнал проведених складських документів.",`<button class="btn btn-primary" data-action="new-document">＋ Нова операція</button>`)}
      <div class="notice">Видаток можна провести лише за наявності достатнього залишку. У хмарному режимі зміни синхронізуються через Firebase; без мережі вони зберігаються локально у цьому браузері.</div>
      <div class="panel"><div class="summary-row" style="margin-bottom:13px"><span>Документів: <strong>${docs.length}</strong></span><span>Проведено: <strong>${docs.filter(d=>d.status==="Проведено").length}</strong></span><span>Чернеток: <strong>${docs.filter(d=>d.status==="Чернетка").length}</strong></span></div>
      <div class="table-wrap"><table><thead><tr><th>№ документа</th><th>Тип</th><th>Контрагент</th><th>Позицій</th><th>Сума</th><th>Дата</th><th>Стан</th><th>Дії</th></tr></thead><tbody>${docs.map(d=>`<tr><td class="product-name">${esc(d.number)}</td><td>${d.type==="Надходження"?badge(d.type,"green"):badge(d.type,"blue")}</td><td>${esc(party(d.party)?.name||"—")}</td><td>${d.items.length}</td><td>${money(d.items.reduce((s,i)=>s+i.qty*i.price,0))}</td><td>${date(d.date)}</td><td>${badge(d.status,d.status==="Проведено"?"green":d.status==="Скасовано"?"gray":"amber")}</td><td><div class="row-actions"><button class="btn btn-small" data-action="view-document" data-id="${d.id}">Деталі</button>${d.status==="Чернетка"?`<button class="btn btn-small" data-action="edit-document" data-id="${d.id}">Редагувати</button><button class="btn btn-small" data-action="post-document" data-id="${d.id}">Провести</button><button class="btn btn-small btn-danger" data-action="cancel-document" data-id="${d.id}">Скасувати</button>`:""}</div></td></tr>`).join("")||`<tr><td colspan="8" class="empty">Документів поки немає</td></tr>`}</tbody></table></div></div>`;
  }
  function ordersPage(){
    const list=[...state.orders].filter(o=>{
      const matchesStatus=orderFilter==="Усі"||o.status===orderFilter;
      const search=orderSearch.trim().toLocaleLowerCase("uk");
      const matchesSearch=!search||String(o.number||"").toLocaleLowerCase("uk").includes(search)||String(o.phone||"").toLocaleLowerCase("uk").includes(search);
      return matchesStatus&&matchesSearch;
    }).sort((a,b)=>new Date(b.date||b.createdAt?.toDate?.()||0)-new Date(a.date||a.createdAt?.toDate?.()||0));
    return `${pageHead("Замовлення","Обробляйте замовлення клієнтів та контролюйте їхні статуси.",`<button class="btn btn-primary" data-action="new-order">＋ Нове замовлення</button>`)}
      <div class="panel"><div class="toolbar"><select class="field" id="orderFilter" aria-label="Фільтр статусу"><option>Усі</option>${["Нове","Прийняте","Відвантажене","Скасоване"].map(s=>`<option ${orderFilter===s?"selected":""}>${s}</option>`).join("")}</select><input class="field search" id="orderSearch" type="search" placeholder="Номер або телефон" value="${esc(orderSearch)}" aria-label="Пошук за номером або телефоном"><button type="button" class="btn btn-small" id="notificationPermission">Сповіщення</button><span class="summary-row">Замовлень: <strong>${state.orders.length}</strong></span><span class="summary-row">Нові: <strong>${state.orders.filter(o=>o.status==="Нове"||o.status==="new").length}</strong></span></div>
      <div class="order-card-list">${list.map(o=>`<article class="order-card">
        <div class="order-card-head"><div><strong class="product-name">${esc(o.number)}</strong><div class="muted">${date(o.date||o.createdAt?.toDate?.()||new Date())}</div></div>${badge(o.status,o.status==="Відвантажене"||o.status==="shipped"?"green":o.status==="Скасоване"||o.status==="cancelled"?"gray":o.status==="Прийняте"||o.status==="accepted"?"blue":"amber")}</div>
        <div class="order-card-client"><strong>${esc(o.name)}</strong><div>${esc(o.phone)}${o.email?` · ${esc(o.email)}`:""}</div></div>
        ${o.note?`<p class="order-card-note">${esc(o.note)}</p>`:""}
        <div class="order-card-items">${o.items.map(item=>{const p=product(item.productId);return `<div><span>${esc(p?.name||item.productName||"Товар")}</span><strong>${number(item.qty)} × ${money(item.price)}</strong></div>`}).join("")}</div>
        <div class="order-card-total"><span>Сума</span><strong>${money(o.items.reduce((s,i)=>s+i.qty*i.price,0))}</strong></div>
        <div class="row-actions"><button class="btn btn-small" data-action="view-order" data-id="${o.id}">Деталі</button><button class="btn btn-small" data-action="print-order" data-id="${o.id}">Друк</button>${o.status==="Нове"||o.status==="new"?`<button class="btn btn-small" data-action="accept-order" data-id="${o.id}">Прийняти</button>`:""}${o.status==="Прийняте"||o.status==="accepted"?`<button class="btn btn-small" data-action="ship-order" data-id="${o.id}">Відвантажити</button>`:""}${["Нове","Прийняте","new","accepted"].includes(o.status)?`<button class="btn btn-small btn-danger" data-action="cancel-order" data-id="${o.id}">Скасувати</button>`:""}</div>
      </article>`).join("")||`<div class="empty">Замовлень у цьому статусі немає</div>`}</div></div>`;
  }
  function counterpartiesPage(){
    return `${pageHead("Контрагенти","Довідник постачальників і покупців для складських документів.",`<button class="btn btn-primary" data-action="edit-party">＋ Додати контрагента</button>`)}
      <div class="panel"><div class="table-wrap"><table><thead><tr><th>Назва</th><th>Тип</th><th>ЄДРПОУ / ІПН</th><th>Контакти</th><th>Адреса</th><th>Дії</th></tr></thead><tbody>${state.counterparties.map(p=>`<tr><td class="product-name">${esc(p.name)}</td><td>${badge(p.type,p.type==="Покупець"?"blue":"green")}</td><td>${esc(p.tax||"—")}</td><td>${esc(p.email||"—")}${p.phone?`<div class="muted">${esc(p.phone)}</div>`:""}</td><td>${esc(p.address||"—")}</td><td><div class="row-actions"><button class="btn btn-small" data-action="edit-party" data-id="${p.id}">Змінити</button><button class="btn btn-small btn-danger" data-action="delete-party" data-id="${p.id}">Видалити</button></div></td></tr>`).join("")||`<tr><td colspan="6" class="empty">Контрагентів ще не додано</td></tr>`}</tbody></table></div></div>`;
  }
  function scannerPage(){
    return `${pageHead("Сканер штрихкодів","Зчитуйте EAN-13 камерою або введіть код вручну, а потім перетворіть список на чернетку документа.",`<button class="btn btn-primary" data-action="start-camera">Увімкнути камеру</button>`)}
      <div class="grid-2 scanner-layout">
        <div class="panel"><div class="scanner-video-wrap"><video id="scannerVideo" playsinline muted aria-label="Відео сканера штрихкодів"></video><div class="scanner-frame" aria-hidden="true"></div></div>
          <p class="panel-sub">Камерний режим доступний у браузерах з Barcode Detection API та дозволом на камеру. Ручне введення працює завжди.</p>
          <form id="scannerForm" class="form-grid"><div class="form-group"><label for="scannerBarcode">Штрихкод EAN-13</label><input id="scannerBarcode" name="barcode" inputmode="numeric" pattern="[0-9]{13}" maxlength="13" autocomplete="off" required></div><div class="form-group"><label for="scannerQty">Кількість</label><input id="scannerQty" name="qty" type="number" min="0.001" step="0.001" value="1" required></div><div class="form-group full"><button class="btn btn-primary" type="submit">Додати скан</button></div></form>
        </div>
        <div class="panel"><div class="panel-head"><div><h2 class="panel-title">Список сканування</h2><p class="panel-sub">Знайдено позицій: <strong id="scanCount">${state.scanQueue.length}</strong></p></div><button class="btn btn-small" data-action="clear-scans">Очистити</button></div>
          <div id="scanQueueContent">${scanQueueMarkup()}</div>
          <div class="scanner-actions"><button class="btn" data-action="scan-to-document" ${state.scanQueue.length?"":"disabled"}>Створити чернетку документа</button></div>
        </div>
      </div>`;
  }
  function scanQueueMarkup(){
    if(!state.scanQueue.length)return `<div class="empty">Список сканування порожній.</div>`;
    return `<div class="table-wrap"><table><thead><tr><th>Штрихкод</th><th>Товар</th><th>Кількість</th><th>Статус</th><th>Дії</th></tr></thead><tbody>${state.scanQueue.map((item,index)=>{const p=product(item.productId);return `<tr><td class="barcode">${esc(item.barcode)}</td><td>${esc(p?.name||"Невідомий товар")}</td><td><input class="field scan-qty" type="number" min="0.001" step="0.001" value="${item.qty}" data-scan-qty="${index}" aria-label="Кількість для ${esc(item.barcode)}"></td><td>${p?badge("Знайдено","green"):badge("Не знайдено","amber")}</td><td>${p?"":`<button class="btn btn-small" data-action="create-scan-product" data-barcode="${esc(item.barcode)}">Створити товар</button>`}<button class="btn btn-small btn-danger" data-action="remove-scan" data-index="${index}" aria-label="Видалити рядок">Видалити</button></td></tr>`}).join("")}</tbody></table></div>`;
  }
  function renderScanQueue(){
    const root=document.getElementById("scanQueueContent");
    if(root)root.innerHTML=scanQueueMarkup();
    const count=document.getElementById("scanCount");
    if(count)count.textContent=String(state.scanQueue.length);
    const create=document.querySelector('[data-action="scan-to-document"]');
    if(create)create.disabled=!state.scanQueue.length;
  }
  function scanBarcode(barcode,qty=1){
    const code=String(barcode||"").trim(),amount=Number(qty);
    if(!/^\d{13}$/.test(code)){toast("Введіть штрихкод із 13 цифр.",true);return}
    if(!Number.isFinite(amount)||amount<=0){toast("Кількість має бути більшою за нуль.",true);return}
    const p=state.products.find(item=>item.barcode===code),existing=state.scanQueue.find(item=>item.barcode===code);
    if(existing)existing.qty=Number((existing.qty+amount).toFixed(3));
    else state.scanQueue.push({barcode:code,productId:p?.id||null,qty:amount});
    recordAudit("Сканування",`${code} × ${number(amount)}`);
    persist();renderScanQueue();
    const input=document.getElementById("scannerBarcode");
    if(input){input.value="";input.focus()}
  }
  let scannerBusy=false,scannerLocked=false,scannerEmptyAt=0;
  async function startCamera(){
    if(!navigator.mediaDevices?.getUserMedia||!("BarcodeDetector" in window)){toast("Цей браузер не підтримує камерне сканування. Використайте ручне введення.",true);return}
    try{
      const detector=new BarcodeDetector({formats:["ean_13"]});
      scannerStream=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:"environment"}},audio:false});
      const video=document.getElementById("scannerVideo");
      if(!video){stopCamera();return}
      video.srcObject=scannerStream;await video.play();
      scannerTimer=window.setInterval(async()=>{
        if(scannerBusy||video.readyState<2)return;
        scannerBusy=true;
        try{
          const codes=await detector.detect(video);
          if(codes.length){
            scannerEmptyAt=0;
            if(!scannerLocked){scannerLocked=true;scanBarcode(codes[0].rawValue,1)}
          }else if(scannerLocked){
            scannerEmptyAt=scannerEmptyAt||Date.now();
            if(Date.now()-scannerEmptyAt>900)scannerLocked=false;
          }
        }
        catch(error){stopCamera();toast(`Помилка сканування камери: ${error.message||"невідома помилка"}`,true)}
        finally{scannerBusy=false}
      },450);
      toast("Камеру запущено. Наведіть її на штрихкод EAN-13.");
    }catch(error){stopCamera();toast(`Не вдалося запустити камеру: ${error.message||"перевірте дозвіл браузера"}`,true)}
  }
  function stopCamera(){
    if(scannerTimer){clearInterval(scannerTimer);scannerTimer=null}
    if(scannerStream){scannerStream.getTracks().forEach(track=>track.stop());scannerStream=null}
    const video=document.getElementById("scannerVideo");
    if(video)video.srcObject=null;
  }
  function managePage(){
    return `${pageHead("Керування даними","Редагуйте довідники, що використовуються в каталозі та складських документах.",`<button class="btn btn-primary" data-action="edit-category">＋ Додати категорію</button>`)}
      <div class="grid-2"><section class="panel"><div class="panel-head"><div><h2 class="panel-title">Категорії товарів</h2><p class="panel-sub">Товарів у довіднику: ${state.products.length}</p></div></div><div class="table-wrap"><table><thead><tr><th>Категорія</th><th>Товарів</th><th>Залишок</th><th>Дії</th></tr></thead><tbody>${state.categories.map((category,index)=>{const products=state.products.filter(p=>p.category===category);return `<tr><td>${esc(category)}</td><td>${products.length}</td><td>${number(products.reduce((sum,p)=>sum+p.qty,0))}</td><td><div class="row-actions"><button class="btn btn-small" data-action="edit-category" data-index="${index}">Змінити</button><button class="btn btn-small btn-danger" data-action="delete-category" data-index="${index}">Видалити</button></div></td></tr>`}).join("")||`<tr><td colspan="4" class="empty">Категорій ще немає</td></tr>`}</tbody></table></div></section>
      <section class="panel"><div class="panel-head"><div><h2 class="panel-title">Інші довідники</h2><p class="panel-sub">Перейти до керування товарами та контрагентами</p></div></div><div class="manage-links"><button class="btn" data-page="products">Товари та залишки</button><button class="btn" data-page="counterparties">Контрагенти</button><button class="btn" data-page="scanner">Сканер штрихкодів</button></div></section></div>`;
  }
  function adminPage(){
    const bytes=new Blob([JSON.stringify(state)]).size;
    const employeeCount=Auth.getEmployees ? Auth.getEmployees().length : 0;
    return `${pageHead("Локальне адміністрування","Стан локальних даних та журнал дій цього браузера.",`<button class="btn" data-action="export-audit">Експортувати журнал</button>`)}
      <div class="notice"><strong>Захищений режим:</strong> доступ до цього розділу перевіряється локальною сесією. Firebase-ролі залишатимуться окремим серверним рівнем безпеки.</div>
      <div class="metrics"><div class="metric"><div class="metric-top">Стан програми</div><div class="metric-value">Локально</div><div class="metric-note">Працює без сервера</div></div><div class="metric"><div class="metric-top">Розмір даних</div><div class="metric-value">${number(bytes/1024)} KB</div><div class="metric-note">Приблизний обсяг JSON</div></div><div class="metric"><div class="metric-top">Подій у журналі</div><div class="metric-value">${state.audit.length}</div><div class="metric-note">Зберігаються останні 500</div></div><div class="metric"><div class="metric-top">Облікові записи працівників</div><div class="metric-value">${employeeCount}</div><div class="metric-note">Активні та вимкнені записи</div></div></div>
      <section class="panel"><div class="panel-head"><div><h2 class="panel-title">Облікові записи та паролі</h2><p class="panel-sub">Керування працівниками та паролем адміністратора</p></div></div><div class="manage-links"><button type="button" class="btn" data-action="open-accounts">Керувати працівниками</button><button type="button" class="btn" data-action="change-admin-password">Змінити пароль адміністратора</button></div></section>
      <section class="panel"><div class="panel-head"><div><h2 class="panel-title">Журнал дій</h2><p class="panel-sub">Нові події відображаються першими</p></div></div><div class="table-wrap"><table><thead><tr><th>Дата й час</th><th>Дія</th><th>Деталі</th></tr></thead><tbody>${[...state.audit].reverse().map(entry=>`<tr><td>${new Intl.DateTimeFormat("uk-UA",{dateStyle:"short",timeStyle:"short"}).format(new Date(entry.date))}</td><td>${esc(entry.action)}</td><td>${esc(entry.detail)}</td></tr>`).join("")||`<tr><td colspan="3" class="empty">Журнал поки порожній.</td></tr>`}</tbody></table></div></section>`;
  }
  function reportsPage(){
    const movement=state.documents.filter(d=>d.status==="Проведено").flatMap(d=>d.items.map(i=>({...i,type:d.type,date:d.date,number:d.number,party:party(d.party)?.name||""})));
    const categoryValue=state.categories.map(c=>({name:c,value:state.products.filter(p=>p.category===c).reduce((s,p)=>s+p.qty*p.price,0)})).sort((a,b)=>b.value-a.value);
    const max=Math.max(1,...categoryValue.map(c=>c.value));
    const now=Date.now(),since30=now-30*86400000,since14=now-14*86400000;
    const recentDocs=state.documents.filter(d=>d.status==="Проведено"&&new Date(d.date).getTime()>=since30);
    const valueFor=type=>recentDocs.filter(d=>d.type===type).reduce((sum,d)=>sum+d.items.reduce((subtotal,item)=>subtotal+item.qty*item.price,0),0);
    const topIssued=new Map(),dailyMovement=new Map();
    movement.forEach(item=>{
      if(item.type!=="Видаток")return;
      const key=Number(item.productId),entry=topIssued.get(key)||{productId:key,name:item.productName||product(key)?.name||"Видалений товар",qty:0,value:0};
      entry.qty+=item.qty;entry.value+=item.qty*item.price;topIssued.set(key,entry);
    });
    recentDocs.filter(d=>new Date(d.date).getTime()>=since14).forEach(doc=>{
      const day=new Date(doc.date).toLocaleDateString("sv-SE"),entry=dailyMovement.get(day)||{day,incoming:0,outgoing:0};
      doc.items.forEach(item=>{entry[doc.type==="Надходження"?"incoming":"outgoing"]+=item.qty});
      dailyMovement.set(day,entry);
    });
    const topList=[...topIssued.values()].sort((a,b)=>b.qty-a.qty).slice(0,10);
    const dailyList=[...dailyMovement.values()].sort((a,b)=>a.day.localeCompare(b.day));
    return `${pageHead("Звіти","Оперативна аналітика та експорт складських даних.",`<button class="btn" data-action="export-stock">↓ Експорт залишків CSV</button>`)}
      <div class="metrics"><div class="metric"><div class="metric-top">Загальна вартість <span class="metric-icon">₴</span></div><div class="metric-value">${money(stockValue())}</div><div class="metric-note">Залишки × ціна товару</div></div><div class="metric"><div class="metric-top">Проведені документи <span class="metric-icon">▤</span></div><div class="metric-value">${state.documents.filter(d=>d.status==="Проведено").length}</div><div class="metric-note">Надходження та видаток</div></div><div class="metric"><div class="metric-top">Всього позицій <span class="metric-icon">▦</span></div><div class="metric-value">${state.products.length}</div><div class="metric-note">У каталозі товарів</div></div><div class="metric"><div class="metric-top">Замовлення <span class="metric-icon">▣</span></div><div class="metric-value">${state.orders.length}</div><div class="metric-note">Усі статуси</div></div></div>
      <div class="metrics"><div class="metric"><div class="metric-top">Надходження за 30 днів</div><div class="metric-value">${money(valueFor("Надходження"))}</div><div class="metric-note">За проведеними документами</div></div><div class="metric"><div class="metric-top">Видаток за 30 днів</div><div class="metric-value">${money(valueFor("Видаток"))}</div><div class="metric-note">За проведеними документами</div></div></div>
      <div class="grid-2"><div class="panel"><div class="panel-head"><div><h2 class="panel-title">Вартість запасів за категоріями</h2><p class="panel-sub">Оцінка поточних залишків у гривнях</p></div></div><div class="bar-list">${categoryValue.map(c=>`<div class="bar-row"><span class="bar-label">${esc(c.name)}</span><div class="bar-track"><div class="bar-fill" style="width:${Math.max(2,Math.round(c.value/max*100))}%"></div></div><span class="bar-value">${money(c.value)}</span></div>`).join("")}</div></div>
      <div class="panel"><div class="panel-head"><div><h2 class="panel-title">Експорт даних</h2><p class="panel-sub">Завантажте звіти у форматі CSV</p></div></div><div style="display:grid;gap:10px"><button class="btn" data-action="export-stock">Залишки товарів</button><button class="btn" data-action="export-movements">Журнал руху товарів</button><button class="btn" data-action="export-orders">Замовлення</button><button class="btn" data-action="export-top">Топ товарів за видатком</button></div></div></div>
      <div class="grid-2"><section class="panel"><div class="panel-head"><div><h2 class="panel-title">Рух за днями</h2><p class="panel-sub">Кількість одиниць за останні 14 днів</p></div></div><div class="table-wrap"><table><thead><tr><th>Дата</th><th>Надходження</th><th>Видаток</th></tr></thead><tbody>${dailyList.map(day=>`<tr><td>${date(day.day)}</td><td>${number(day.incoming)}</td><td>${number(day.outgoing)}</td></tr>`).join("")||`<tr><td colspan="3" class="empty">Операцій за цей період немає</td></tr>`}</tbody></table></div></section>
      <section class="panel"><div class="panel-head"><div><h2 class="panel-title">Топ-10 за видатком</h2><p class="panel-sub">За всіма проведеними видатковими документами</p></div></div><div class="table-wrap"><table><thead><tr><th>Товар</th><th>Кількість</th><th>Сума</th></tr></thead><tbody>${topList.map(item=>`<tr><td>${esc(item.name)}</td><td>${number(item.qty)}</td><td>${money(item.value)}</td></tr>`).join("")||`<tr><td colspan="3" class="empty">Проведених видаткових документів немає</td></tr>`}</tbody></table></div></section></div>
      <div class="panel"><div class="panel-head"><div><h2 class="panel-title">Товари для поповнення</h2><p class="panel-sub">Залишок дорівнює або нижчий за мінімальний поріг</p></div><button class="btn btn-small" data-action="export-low">Експорт списку</button></div><div class="table-wrap"><table><thead><tr><th>Товар</th><th>Категорія</th><th>Залишок</th><th>Мінімум</th><th>Вартість на складі</th></tr></thead><tbody>${lowProducts().map(p=>`<tr><td class="product-name">${esc(p.name)}</td><td>${esc(p.category)}</td><td>${number(p.qty)} ${esc(p.unit)}</td><td>${number(p.min)} ${esc(p.unit)}</td><td>${money(p.qty*p.price)}</td></tr>`).join("")||`<tr><td colspan="5" class="empty">Немає товарів для поповнення</td></tr>`}</tbody></table></div></div>`;
  }
  function settingsPage(){
    return `${pageHead("Налаштування","Керуйте локальними даними та резервними копіями.",`<span class="local-tag">Режим сховища</span>`)}
      <div class="notice"><strong>Важливо:</strong> для спільної роботи налаштуйте Firebase. Без мережі або ключів застосунок продовжує працювати локально через localStorage.</div>
      <div class="settings-grid"><div class="panel setting-card"><h3>Безпека облікового запису</h3><p>Змініть власний пароль або пароль адміністратора.</p>${state.role==="employee"?`<button class="btn" data-action="change-employee-password">Змінити власний пароль</button>`:`<button class="btn" data-action="change-admin-password">Змінити пароль адміністратора</button>`}</div>
      <div class="panel setting-card guest-link-card"><h3>Посилання для замовників</h3><p id="guestLinkValue">https://maxvojchuk.github.io/Sklad-ua/guest.html</p><img id="guestQrImage" src="./standalone/img/guest-link-qr.svg" alt="QR-код гостьової сторінки" width="174" height="174"><div class="guest-link-actions"><button type="button" class="btn" data-action="copy-guest-link">Копіювати</button><button type="button" class="btn btn-primary" data-action="print-guest-link">Друк QR-коду</button></div></div>
      <div class="panel setting-card"><h3>Експорт резервної копії</h3><p>Завантажте повну копію локальних товарів, довідників, кошика, документів, замовлень і журналу у форматі JSON.</p><button class="btn btn-primary" data-action="backup">Завантажити резервну копію</button></div>
      <div class="panel setting-card"><h3>Відновлення з файлу</h3><p>Імпортуйте раніше збережену копію цієї локальної програми.</p><button class="btn" data-action="import-backup">Вибрати JSON-файл</button><input id="backupFile" class="file-input" type="file" accept=".json,application/json"></div>
      <div class="panel setting-card"><h3>Демонстраційні дані</h3><p>Початковий набір: 50 товарів, 8 категорій, 10 контрагентів, приклади документів і замовлення.</p><button class="btn btn-danger" data-action="reset">Відновити початкові дані</button></div>
      <div class="panel setting-card"><h3>Стан сховища</h3><p>Дані зберігаються автоматично після кожної зміни.</p><div class="summary-row"><span>Товарів: <strong>${state.products.length}</strong></span><span>Документів: <strong>${state.documents.length}</strong></span><span>Замовлень: <strong>${state.orders.length}</strong></span></div></div></div>
      <div class="footer-note">Склад.ua · Автономний режим · Демо-дані адаптовано з проєкту</div>`;
  }
  function showModal(title,body,submitLabel="Зберегти"){
    overlay.innerHTML=`<div class="modal-backdrop" data-action="close-modal"><form class="modal" id="modalForm"><div class="modal-head"><h2>${title}</h2><button type="button" class="btn btn-small" data-action="close-modal">✕</button></div><div class="modal-body">${body}</div><div class="modal-foot"><button type="button" class="btn" data-action="close-modal">Скасувати</button><button class="btn btn-primary" type="submit">${submitLabel}</button></div></form></div>`;
    addTableLabels(overlay);
    overlay.querySelector(".modal-backdrop").addEventListener("click",e=>{if(e.target===e.currentTarget)closeModal()});
  }
  function closeModal(){if(pendingFromScanner){pendingDocumentItems=[];pendingFromScanner=false}overlay.innerHTML=""}
  function openProduct(id,barcode=""){
    if(!Auth.requireRole("employee"))return;
    const p=id?product(id):{name:"",category:state.categories[0]||categories[0],barcode,unit:"шт.",price:"",min:5,qty:0,active:true};
    showModal(id?"Редагувати товар":"Новий товар",`<div class="form-grid">
      <div class="form-group full"><label for="pName">Назва товару *</label><input id="pName" name="name" required maxlength="190" value="${esc(p.name)}"></div>
      <div class="form-group"><label for="pCategory">Категорія *</label><input id="pCategory" name="category" list="categoryList" required value="${esc(p.category)}"><datalist id="categoryList">${state.categories.map(c=>`<option value="${esc(c)}">`).join("")}</datalist></div>
      <div class="form-group"><label for="pBarcode">Штрихкод (13 цифр) *</label><input id="pBarcode" name="barcode" required pattern="[0-9]{13}" maxlength="13" value="${esc(p.barcode)}"></div>
      <div class="form-group"><label for="pUnit">Одиниця виміру *</label><input id="pUnit" name="unit" required value="${esc(p.unit)}"></div>
      <div class="form-group"><label for="pPrice">Ціна, грн *</label><input id="pPrice" name="price" type="number" min="0" step="0.01" required value="${esc(p.price)}"></div>
      <div class="form-group"><label for="pMin">Мінімальний залишок</label><input id="pMin" name="min" type="number" min="0" step="0.001" value="${esc(p.min)}"></div>
      ${id?`<div class="form-group"><label>Поточний залишок</label><div style="padding:10px;border:1px solid var(--line);border-radius:7px;color:#34415a;font-size:12px">${number(p.qty)} ${esc(p.unit)} <span class="muted">· змінюється через складські операції</span></div></div>`:`<div class="form-group"><label for="pQty">Стартовий залишок</label><input id="pQty" name="qty" type="number" min="0" step="0.001" value="0"></div>`}
      <div class="form-group full"><label><input type="checkbox" name="active" ${p.active?"checked":""}> Товар активний</label></div></div>`);
    overlay.querySelector("#modalForm").addEventListener("submit",async e=>{
      e.preventDefault();const f=new FormData(e.currentTarget),barcode=String(f.get("barcode")).trim();
      if(state.products.some(x=>x.barcode===barcode&&x.id!==Number(id))){toast("Такий штрихкод уже використовується.",true);return}
      const obj={id:id?Number(id):state.next.product++,name:String(f.get("name")).trim(),category:String(f.get("category")).trim(),barcode,unit:String(f.get("unit")).trim(),price:Number(f.get("price")),min:Number(f.get("min")||0),qty:id?p.qty:Number(f.get("qty")||0),active:f.has("active")};
      if(id)state.products[state.products.findIndex(x=>x.id===Number(id))]=obj;else state.products.push(obj);
      if(Cloud.isReady()){
        try{await Cloud.saveProduct(obj)}catch(error){toast(error.message||"Не вдалося зберегти товар у хмарі.",true);return}
      }
      if(!id){const scanned=state.scanQueue.find(item=>item.barcode===barcode);if(scanned){scanned.productId=obj.id;persist()}}
      recordAudit(id?"Оновлення товару":"Створення товару",`${obj.name} (${obj.barcode})`);persist();closeModal();draw();toast(id?"Товар оновлено":"Товар додано");
    });
  }
  function documentLineMarkup(item={}){
    const options=state.products.filter(p=>p.active||p.id===Number(item.productId));
    const selected=Number(item.productId)||options[0]?.id;
    const p=product(selected);
    return `<div class="order-line document-line">
      <div class="form-group"><label>Товар</label><select name="productId" required>${options.map(option=>`<option value="${option.id}" ${option.id===selected?"selected":""}>${esc(option.name)} — ${number(option.qty)} ${esc(option.unit)}</option>`).join("")}</select></div>
      <div class="form-group"><label>Кількість</label><input name="qty" type="number" min="0.001" step="0.001" value="${item.qty||1}" required></div>
      <div class="form-group"><label>Ціна, грн</label><input name="price" type="number" min="0" step="0.01" value="${item.price??p?.price??0}" required></div>
      <button type="button" class="btn btn-danger" data-action="remove-document-line" aria-label="Видалити рядок товару">×</button>
    </div>`;
  }
  function eligibleParties(type){
    return state.counterparties.filter(counterparty=>type==="Надходження"?counterparty.type!=="Покупець":counterparty.type!=="Постачальник");
  }
  function openDocument(id){
    if(!Auth.requireRole("employee"))return;
    const existing=id?state.documents.find(doc=>doc.id===Number(id)):null;
    const active=state.products.filter(p=>p.active);
    if(!active.length){toast("Спочатку додайте активний товар.",true);return}
    const type=existing?.type||"Надходження",parties=eligibleParties(type);
    const lines=existing?.items?.length?existing.items:pendingDocumentItems.length?pendingDocumentItems:[{}];
    const initialParty=existing?.party||parties[0]?.id||"";
    showModal(existing?"Редагувати чернетку":"Нова складська операція",`<div class="form-grid">
      <div class="form-group"><label for="dType">Тип документа</label><select id="dType" name="type"><option ${type==="Надходження"?"selected":""}>Надходження</option><option ${type==="Видаток"?"selected":""}>Видаток</option></select></div>
      <div class="form-group"><label for="dParty">Контрагент *</label><select id="dParty" name="party" required>${parties.map(p=>`<option value="${p.id}" ${Number(initialParty)===p.id?"selected":""}>${esc(p.name)}</option>`).join("")}</select></div>
      <div class="form-group full"><label>Позиції документа</label><div class="order-lines" id="documentLines">${lines.map(item=>documentLineMarkup(item)).join("")}</div><button type="button" class="btn" data-action="add-document-line">＋ Додати позицію</button><div class="order-draft-total" id="documentDraftTotal"></div></div>
      <div class="form-group full"><label for="dNote">Примітка</label><textarea id="dNote" name="note" maxlength="2000">${esc(existing?.note||"")}</textarea></div></div>`,existing?"Зберегти зміни":"Зберегти чернетку");
    const typeEl=overlay.querySelector("#dType"),partyEl=overlay.querySelector("#dParty");
    const refreshParties=()=>{
      const current=Number(partyEl.value),eligible=eligibleParties(typeEl.value);
      partyEl.innerHTML=eligible.map(p=>`<option value="${p.id}" ${p.id===current?"selected":""}>${esc(p.name)}</option>`).join("");
      if(!eligible.some(p=>p.id===current))partyEl.value=eligible[0]?.id||"";
      partyEl.disabled=!eligible.length;
    };
    typeEl.addEventListener("change",refreshParties);
    overlay.querySelector("#documentLines").addEventListener("change",event=>{
      if(event.target.name==="productId"){const p=product(event.target.value);if(p)event.target.closest(".document-line").querySelector('[name="price"]').value=p.price}
      updateDocumentDraftTotal();
    });
    overlay.querySelector("#documentLines").addEventListener("input",updateDocumentDraftTotal);
    overlay.querySelector("#modalForm").addEventListener("submit",async event=>{
      event.preventDefault();
      const form=new FormData(event.currentTarget),items=[];
      for(const row of event.currentTarget.querySelectorAll(".document-line")){
        const p=product(row.querySelector('[name="productId"]').value),qty=Number(row.querySelector('[name="qty"]').value),price=Number(row.querySelector('[name="price"]').value);
        if(!p||!Number.isFinite(qty)||qty<=0||!Number.isFinite(price)||price<0){toast("Перевірте товар, кількість і ціну в кожному рядку.",true);return}
        items.push({productId:p.id,productName:p.name,unit:p.unit,qty,price});
      }
      if(!items.length){toast("Додайте щонайменше одну позицію.",true);return}
      if(!partyEl.value){toast("Для документа оберіть відповідного контрагента.",true);return}
      const numberId=existing?.id||state.next.document++,documentNumber=existing?.number||`${typeEl.value==="Надходження"?"IN":"OUT"}-${new Date().getFullYear()}-${String(numberId).padStart(3,"0")}`;
      const doc={id:numberId,number:documentNumber,type:typeEl.value,status:"Чернетка",party:Number(form.get("party")),note:String(form.get("note")||"").trim(),date:existing?.date||new Date().toISOString(),items};
      if(existing)state.documents[state.documents.findIndex(entry=>entry.id===existing.id)]=doc;
      else state.documents.push(doc);
      if(Cloud.isReady()){try{await Cloud.saveDocument(doc)}catch(error){toast(error.message||"Не вдалося зберегти документ у хмарі.",true);return}}
      if(pendingFromScanner){state.scanQueue=[];pendingFromScanner=false}
      pendingDocumentItems=[];recordAudit(existing?"Оновлення чернетки":"Створення чернетки",`${documentNumber}: ${items.length} позицій`);persist();closeModal();draw();toast(existing?"Чернетку оновлено":"Чернетку документа збережено.");
    });
    updateDocumentDraftTotal();
  }
  function updateDocumentDraftTotal(){
    const totalEl=overlay.querySelector("#documentDraftTotal");
    if(!totalEl)return;
    const total=[...overlay.querySelectorAll(".document-line")].reduce((sum,row)=>{
      const qty=Number(row.querySelector('[name="qty"]').value)||0,price=Number(row.querySelector('[name="price"]').value)||0;
      return sum+qty*price;
    },0);
    totalEl.textContent=`Попередня сума: ${money(total)}`;
  }
  function orderLineMarkup(){
    const active=state.products.filter(p=>p.active);
    return `<div class="order-line">
      <div class="form-group"><label>Товар</label><select name="productId" required>${active.map(p=>`<option value="${p.id}">${esc(p.name)} — ${money(p.price)}</option>`).join("")}</select></div>
      <div class="form-group"><label>Кількість</label><input name="qty" type="number" min="0.001" step="0.001" value="1" required></div>
      <button type="button" class="btn btn-danger" data-action="remove-order-line" aria-label="Видалити рядок товару">×</button>
    </div>`;
  }
  function openOrder(){
    if(!Auth.requireRole("employee"))return;
    const active=state.products.filter(p=>p.active);
    if(!active.length){toast("Спочатку додайте активний товар.",true);return}
    showModal("Нове замовлення",`<div class="form-grid">
      <div class="form-group"><label for="oName">Ім’я клієнта *</label><input id="oName" name="name" required maxlength="190"></div>
      <div class="form-group"><label for="oEmail">Електронна пошта *</label><input id="oEmail" name="email" type="email" required maxlength="190"></div>
      <div class="form-group"><label for="oPhone">Телефон</label><input id="oPhone" name="phone" maxlength="40"></div>
      <div class="form-group full"><label>Позиції замовлення</label><div class="order-lines" id="orderLines">${orderLineMarkup()}</div><button type="button" class="btn" data-action="add-order-line">＋ Додати позицію</button><div class="order-draft-total" id="orderDraftTotal">Разом: ${money(active[0].price)}</div></div>
      <div class="form-group full"><label for="oNote">Примітка</label><textarea id="oNote" name="note" maxlength="2000"></textarea></div></div>`);
    overlay.querySelector("#modalForm").addEventListener("submit",async e=>{
      e.preventDefault();
      const f=new FormData(e.currentTarget),lines=[...e.currentTarget.querySelectorAll(".order-line")],items=[];
      for(const row of lines){
        const p=product(row.querySelector('[name="productId"]').value),qty=Number(row.querySelector('[name="qty"]').value);
        if(!p||!p.active||!Number.isFinite(qty)||qty<=0){toast("Перевірте товари й кількість у кожному рядку.",true);return}
        const existing=items.find(item=>item.productId===p.id);
        if(existing)existing.qty=Number((existing.qty+qty).toFixed(3));
        else items.push({productId:p.id,productName:p.name,unit:p.unit,qty,price:p.price});
      }
      if(!items.length){toast("Додайте щонайменше один товар до замовлення.",true);return}
      if(Cloud.isReady()){
        try{
          const created=await Cloud.createOrder({name:String(f.get("name")).trim(),email:String(f.get("email")).trim(),phone:String(f.get("phone")||"").trim(),status:"Нове",note:String(f.get("note")||"").trim(),date:new Date().toISOString(),items});
          recordAudit("Створення замовлення",created.number);closeModal();draw();toast("Замовлення створено");return;
        }catch(error){toast(error.message||"Не вдалося створити замовлення.",true);return}
      }
      const id=state.next.order++;      state.orders.push({id,number:`ORD-${new Date().getFullYear()}-${String(id).padStart(3,"0")}`,name:String(f.get("name")).trim(),email:String(f.get("email")).trim(),phone:String(f.get("phone")||"").trim(),status:"Нове",note:String(f.get("note")||"").trim(),date:new Date().toISOString(),items});
      recordAudit("Створення замовлення",state.orders[state.orders.length-1].number);persist();closeModal();draw();toast("Замовлення створено");
    });
    updateOrderDraftTotal();
  }
  function updateOrderDraftTotal(){
    const totalEl=overlay.querySelector("#orderDraftTotal");
    if(!totalEl)return;
    const total=[...overlay.querySelectorAll(".order-line")].reduce((sum,row)=>{
      const p=product(row.querySelector('[name="productId"]').value),qty=Number(row.querySelector('[name="qty"]').value)||0;
      return sum+(p&&qty>0?p.price*qty:0);
    },0);
    totalEl.textContent=`Разом: ${money(total)}`;
  }
  function openCategory(index){
    if(!Auth.requireRole("admin"))return;
    const original=index===undefined?null:state.categories[Number(index)];
    if(index!==undefined&&!original)return;
    showModal(original?"Редагувати категорію":"Нова категорія",`<div class="form-group"><label for="categoryName">Назва *</label><input id="categoryName" name="name" maxlength="100" required value="${esc(original||"")}"></div>`);
    overlay.querySelector("#modalForm").addEventListener("submit",event=>{
      event.preventDefault();
      const name=String(new FormData(event.currentTarget).get("name")||"").trim();
      if(!name){toast("Вкажіть назву категорії.",true);return}
      if(state.categories.some(category=>category.toLocaleLowerCase("uk")===name.toLocaleLowerCase("uk")&&category!==original)){toast("Така категорія вже існує.",true);return}
      if(original){state.categories[Number(index)]=name;state.products.forEach(p=>{if(p.category===original)p.category=name})}
      else state.categories.push(name);
      recordAudit(original?"Оновлення категорії":"Створення категорії",name);
      persist();closeModal();draw();toast(original?"Категорію оновлено":"Категорію додано");
    });
  }
  function openParty(id){
    if(!Auth.requireRole("employee"))return;
    const p=id?party(id):{name:"",type:"Постачальник",tax:"",email:"",phone:"",address:""};
    showModal(id?"Редагувати контрагента":"Новий контрагент",`<div class="form-grid"><div class="form-group full"><label for="cName">Назва *</label><input id="cName" name="name" required value="${esc(p.name)}"></div>
      <div class="form-group"><label for="cType">Тип *</label><select id="cType" name="type">${["Постачальник","Покупець","Постачальник і покупець"].map(x=>`<option ${x===p.type?"selected":""}>${x}</option>`).join("")}</select></div>
      <div class="form-group"><label for="cTax">ЄДРПОУ / ІПН</label><input id="cTax" name="tax" value="${esc(p.tax)}"></div>
      <div class="form-group"><label for="cEmail">Email</label><input id="cEmail" name="email" type="email" value="${esc(p.email)}"></div>
      <div class="form-group"><label for="cPhone">Телефон</label><input id="cPhone" name="phone" value="${esc(p.phone)}"></div>
      <div class="form-group full"><label for="cAddress">Адреса</label><input id="cAddress" name="address" value="${esc(p.address)}"></div></div>`);
    overlay.querySelector("#modalForm").addEventListener("submit",async e=>{
      e.preventDefault();const f=new FormData(e.currentTarget),obj={id:id?Number(id):state.next.counterparty++,name:String(f.get("name")).trim(),type:String(f.get("type")),tax:String(f.get("tax")||"").trim(),email:String(f.get("email")||"").trim(),phone:String(f.get("phone")||"").trim(),address:String(f.get("address")||"").trim()};
      if(Cloud.isReady()){try{await Cloud.saveCounterparty(obj)}catch(error){toast(error.message||"Не вдалося зберегти контрагента.",true);return}}
      if(id)state.counterparties[state.counterparties.findIndex(x=>x.id===Number(id))]=obj;else state.counterparties.push(obj);recordAudit(id?"Оновлення контрагента":"Створення контрагента",obj.name);persist();closeModal();draw();toast(id?"Дані оновлено":"Контрагента додано");
    });
  }
  function exportFile(filename,content,type="text/csv;charset=utf-8"){
    const blob=new Blob(["\ufeff",content],{type}),url=URL.createObjectURL(blob),a=document.createElement("a");a.href=url;a.download=filename;a.click();URL.revokeObjectURL(url);
  }
  const csvCell=v=>`"${String(v??"").replace(/"/g,'""')}"`;
  function exportStock(list=state.products,filename="warehouse-stock.csv"){const data=[["Товар","Категорія","Штрихкод","Одиниця","Ціна, грн","Залишок","Мінімум","Вартість, грн"],...list.map(p=>[p.name,p.category,p.barcode,p.unit,p.price,p.qty,p.min,(p.price*p.qty).toFixed(2)])];exportFile(filename,data.map(r=>r.map(csvCell).join(";")).join("\r\n"))}
  function doExport(action){
    if(action==="export-stock")exportStock();
    if(action==="export-low")exportStock(lowProducts(),"warehouse-low-stock.csv");
    if(action==="export-movements"){const lines=[["Документ","Тип","Дата","Контрагент","Товар","Штрихкод","Кількість","Ціна, грн","Сума, грн"]];state.documents.filter(d=>d.status==="Проведено").forEach(d=>d.items.forEach(i=>{const p=product(i.productId);lines.push([d.number,d.type,date(d.date),party(d.party)?.name||"",p?.name||"Видалений товар",p?.barcode||"",i.qty,i.price,(i.qty*i.price).toFixed(2)])}));exportFile("warehouse-movements.csv",lines.map(r=>r.map(csvCell).join(";")).join("\r\n"))}
    if(action==="export-orders"){const lines=[["Номер","Клієнт","Email","Статус","Дата","Сума, грн"],...state.orders.map(o=>[o.number,o.name,o.email,o.status,date(o.date),o.items.reduce((s,i)=>s+i.qty*i.price,0).toFixed(2)])];exportFile("warehouse-orders.csv",lines.map(r=>r.map(csvCell).join(";")).join("\r\n"))}
    if(action==="export-top"){const totals=new Map();state.documents.filter(d=>d.status==="Проведено"&&d.type==="Видаток").forEach(d=>d.items.forEach(item=>{const current=totals.get(item.productId)||{productId:item.productId,qty:0,value:0};current.qty+=item.qty;current.value+=item.qty*item.price;totals.set(item.productId,current)}));const lines=[["Товар","Штрихкод","Кількість","Сума, грн"],...[...totals.values()].sort((a,b)=>b.qty-a.qty).slice(0,10).map(item=>{const p=product(item.productId);return[p?.name||"Видалений товар",p?.barcode||"",item.qty,item.value.toFixed(2)]})];exportFile("warehouse-top-issued.csv",lines.map(row=>row.map(csvCell).join(";")).join("\r\n"))}
    if(action==="export-audit"){const lines=[["Дата","Дія","Деталі"],...state.audit.map(entry=>[date(entry.date),entry.action,entry.detail])];exportFile("warehouse-audit.csv",lines.map(row=>row.map(csvCell).join(";")).join("\r\n"))}
  }
  function postDocument(id){
    if(!Auth.requireRole("employee"))return;
    const d=state.documents.find(x=>x.id===Number(id));if(!d||d.status!=="Чернетка")return;
    for(const item of d.items){
      if(!product(item.productId)){toast("Документ містить товар, якого немає у довіднику.",true);return}
    }
    if(d.type==="Видаток"){
      const required=new Map();
      d.items.forEach(item=>required.set(item.productId,(required.get(item.productId)||0)+item.qty));
      for(const [productId,qty] of required){
        const p=product(productId);
        if(!p||p.qty<qty){toast(`Неможливо провести: недостатній залишок товару «${p?.name||"невідомий"}».`,true);return}
      }
    }
    if(Cloud.isReady()){
      (async()=>{try{await Cloud.postDocument(Number(id));recordAudit("Проведення документа",d.number);toast("Документ проведено")}catch(error){toast(error.message||"Не вдалося провести документ.",true)}})();
      return;
    }
    d.items.forEach(i=>{const p=product(i.productId);p.qty=Number((p.qty+(d.type==="Надходження"?i.qty:-i.qty)).toFixed(3))});d.status="Проведено";recordAudit("Проведення документа",d.number);persist();draw();toast("Документ проведено");
  }
  function cancelDocument(id){
    if(!Auth.requireRole("employee"))return;
    const doc=state.documents.find(entry=>entry.id===Number(id));
    if(!doc||doc.status!=="Чернетка"){toast("Скасувати можна лише чернетку документа.",true);return}
    if(Cloud.isReady()){
      (async()=>{try{await Cloud.cancelDocument(Number(id));recordAudit("Скасування документа",doc.number);toast("Чернетку скасовано.")}catch(error){toast(error.message||"Не вдалося скасувати документ.",true)}})();
      return;
    }
    doc.status="Скасовано";recordAudit("Скасування документа",doc.number);persist();draw();toast("Чернетку скасовано.");
  }
  function showDocumentDetails(id){
    const doc=state.documents.find(entry=>entry.id===Number(id));
    if(!doc)return;
    const total=doc.items.reduce((sum,item)=>sum+item.qty*item.price,0);
    showModal(`Документ ${esc(doc.number)}`,`<p>${badge(doc.status,doc.status==="Проведено"?"green":doc.status==="Скасовано"?"gray":"amber")} · ${esc(doc.type)} · ${date(doc.date)}</p>
      <p>${esc(party(doc.party)?.name||"Без контрагента")}</p>${doc.note?`<p>${esc(doc.note)}</p>`:""}
      <div class="table-wrap"><table><thead><tr><th>Товар</th><th>Кількість</th><th>Ціна</th><th>Сума</th></tr></thead><tbody>${doc.items.map(item=>{const p=product(item.productId);return `<tr><td>${esc(p?.name||item.productName||"Видалений товар")}</td><td>${number(item.qty)} ${esc(p?.unit||item.unit||"")}</td><td>${money(item.price)}</td><td>${money(item.qty*item.price)}</td></tr>`}).join("")}</tbody></table></div>
      <p class="cart-total"><span>Разом</span><strong>${money(total)}</strong></p>`,"Закрити");
    overlay.querySelector(".modal-foot").innerHTML=`<button type="button" class="btn" data-action="close-modal">Закрити</button><button type="button" class="btn btn-primary" data-action="print-document" data-id="${doc.id}">Друк</button>`;
    overlay.querySelector("#modalForm").addEventListener("submit",event=>{event.preventDefault();closeModal()});
  }
  function printDocument(id){
    const doc=state.documents.find(entry=>entry.id===Number(id));
    if(!doc)return;
    const total=doc.items.reduce((sum,item)=>sum+item.qty*item.price,0);
    const area=document.getElementById("printArea");
    area.innerHTML=`<h1>Склад.ua — складський документ</h1><p><strong>Номер:</strong> ${esc(doc.number)} · <strong>Тип:</strong> ${esc(doc.type)} · <strong>Дата:</strong> ${date(doc.date)}</p>
      <p><strong>Контрагент:</strong> ${esc(party(doc.party)?.name||"—")}<br><strong>Статус:</strong> ${esc(doc.status)}</p>${doc.note?`<p><strong>Примітка:</strong> ${esc(doc.note)}</p>`:""}
      <table><thead><tr><th>Товар</th><th>Кількість</th><th>Ціна, грн</th><th>Сума, грн</th></tr></thead><tbody>${doc.items.map(item=>{const p=product(item.productId);return `<tr><td>${esc(p?.name||item.productName||"Видалений товар")}</td><td>${number(item.qty)} ${esc(p?.unit||item.unit||"")}</td><td>${money(item.price)}</td><td>${money(item.qty*item.price)}</td></tr>`}).join("")}</tbody><tfoot><tr><th colspan="3">Разом</th><th>${money(total)}</th></tr></tfoot></table>
      <p>Відпустив: ____________________ &nbsp;&nbsp; Отримав: ____________________</p>`;
    window.print();
  }
  const eanLeft=["0001101","0011001","0010011","0111101","0100011","0110001","0101111","0111011","0110111","0001011"];
  const eanMiddle=eanLeft.map(pattern=>[...pattern].reverse().map(bit=>bit==="1"?"0":"1").join(""));
  const eanGroup=["LLLLLL","LLGLGG","LLGGLG","LLGGGL","LGLLGG","LGGLLG","LGGGLL","LGLGLG","LGLGGL","LGGLGL"];
  const eanRight=["1110010","1100110","1101100","1000010","1011100","1001110","1010000","1000100","1001000","1110100"];
  function isValidEan13(code){
    if(!/^\d{13}$/.test(code))return false;
    const sum=[...code.slice(0,12)].reduce((total,digit,index)=>total+Number(digit)*(index%2?3:1),0);
    return (10-sum%10)%10===Number(code[12]);
  }
  function printProductLabel(id){
    const p=product(id);
    if(!p)return;
    if(!isValidEan13(p.barcode)){toast("Штрихкод не є коректним EAN-13, тому етикетку не надруковано.",true);return}
    let bits="101";
    for(let i=1;i<=6;i++){const pattern=eanGroup[Number(p.barcode[0])][i-1];bits+=pattern==="L"?eanLeft[Number(p.barcode[i])]:eanMiddle[Number(p.barcode[i])]}
    bits+="01010";
    for(let i=7;i<13;i++)bits+=eanRight[Number(p.barcode[i])];
    bits+="101";
    const bars=[...bits].map((bit,index)=>bit==="1"?`<rect x="${index}" y="0" width="1" height="${index<3||index>=45&&index<50||index>=92?40:34}"/>`:"").join("");
    const area=document.getElementById("printArea");
    area.innerHTML=`<article class="barcode-label"><h1>${esc(p.name)}</h1><svg viewBox="0 0 95 40" role="img" aria-label="Штрихкод ${esc(p.barcode)}">${bars}</svg><p>${esc(p.barcode)}</p><strong>${money(p.price)}</strong></article>`;
    window.print();
  }
  async function updateOrder(id,status){
    if(!Auth.requireRole("employee"))return;
    const o=state.orders.find(x=>x.id===Number(id));if(!o)return;
    if(Cloud.isReady()){
      try{
        if(status==="Відвантажене"){
          if(o.status!=="Прийняте"){toast("Відвантажити можна лише прийняте замовлення.",true);return}
          await Cloud.shipOrder(Number(id),o.items);
        }else{
          if(status==="Прийняте"&&o.status!=="Нове"){toast("Прийняти можна лише нове замовлення.",true);return}
          if(status==="Скасоване"&&!["Нове","Прийняте"].includes(o.status)){toast("Це замовлення вже не можна скасувати.",true);return}
          await Cloud.updateOrderStatus(Number(id),status);
        }
        toast(`Замовлення ${status.toLocaleLowerCase("uk")}`);
        return;
      }catch(error){
        toast(error.message||"Не вдалося змінити статус замовлення.",true);
        return;
      }
    }
    if(status==="Відвантажене"){
      if(o.status!=="Прийняте"){toast("Відвантажити можна лише прийняте замовлення.",true);return}
      const required=new Map();
      o.items.forEach(item=>required.set(item.productId,(required.get(item.productId)||0)+item.qty));
      for(const [productId,qty] of required){const p=product(productId);if(!p||p.qty<qty){toast(`Недостатній залишок для відвантаження: ${p?.name||"товар"}.`,true);return}}
      o.items.forEach(i=>{const p=product(i.productId);p.qty=Number((p.qty-i.qty).toFixed(3))});
      const did=state.next.document++,num=`OUT-${new Date().getFullYear()}-${String(did).padStart(3,"0")}`;
      let cp=state.counterparties.find(c=>c.email===o.email);
      if(!cp){cp={id:state.next.counterparty++,type:"Покупець",name:o.name,tax:"",email:o.email,phone:o.phone,address:""};state.counterparties.push(cp)}
      state.documents.push({id:did,number:num,type:"Видаток",status:"Проведено",party:cp.id,note:`Відвантаження за замовленням ${o.number}`,date:new Date().toISOString(),items:o.items.map(i=>({...i}))});
    }
    if(status==="Прийняте"&&o.status!=="Нове"){toast("Прийняти можна лише нове замовлення.",true);return}
    if(status==="Скасоване"&&!["Нове","Прийняте"].includes(o.status)){toast("Це замовлення вже не можна скасувати.",true);return}
    o.status=status;recordAudit(`Статус замовлення: ${status}`,o.number);persist();draw();toast(`Замовлення ${status.toLocaleLowerCase("uk")}`);
  }
  document.addEventListener("submit",async e=>{
    if(e.target.id==="scannerForm"){
      if(!canVisitPage("scanner")){e.preventDefault();toast("Сканер недоступний для цієї ролі.",true);return}
      e.preventDefault();const form=new FormData(e.target);scanBarcode(String(form.get("barcode")),Number(form.get("qty")));return;
    }
    if(e.target.id!=="checkoutForm")return;
    if(!canVisitPage("cart")){e.preventDefault();toast("Оформлення замовлення недоступне для цієї ролі.",true);return}
    e.preventDefault();
    const form=new FormData(e.target),items=[];
    for(const entry of state.cart){
      const p=product(entry.productId);
      if(!p||!p.active||entry.qty>p.qty){toast(`Недостатній залишок товару «${p?.name||"видалений товар"}». Перевірте кошик.`,true);return}
      items.push({productId:p.id,productName:p.name,unit:p.unit,qty:entry.qty,price:p.price});
    }
    if(!items.length){toast("Кошик порожній.",true);return}
    if(Cloud.isReady()){
      try{
        const created=await Cloud.createOrder({name:String(form.get("name")).trim(),email:String(form.get("email")).trim(),phone:String(form.get("phone")||"").trim(),note:String(form.get("note")||"").trim(),date:new Date().toISOString(),items});
        recordAudit("Оформлення замовлення",created.number);
        state.cart=[];await Cloud.clearCart();persist();currentPage=state.role==="guest"?"catalog":"orders";draw();toast("Замовлення оформлено та збережено.");
        return;
      }catch(error){toast(error.message||"Не вдалося оформити замовлення.",true);return}
    }
    const id=state.next.order++;
    state.orders.push({id,number:`ORD-${new Date().getFullYear()}-${String(id).padStart(3,"0")}`,name:String(form.get("name")).trim(),email:String(form.get("email")).trim(),phone:String(form.get("phone")||"").trim(),status:"Нове",note:String(form.get("note")||"").trim(),date:new Date().toISOString(),items});
    recordAudit("Оформлення замовлення",state.orders[state.orders.length-1].number);state.cart=[];currentPage=state.role==="guest"?"catalog":"orders";persist();draw();toast("Замовлення оформлено та збережено.");
  });
  document.addEventListener("click",e=>{
    const sidebar=document.getElementById("sidebar");
    if(sidebar.classList.contains("open")&&!e.target.closest("#sidebar")&&!e.target.closest("#menuToggle")){closeMenu();return}
    const nav=e.target.closest("[data-nav]");if(nav){if(!canVisitPage(nav.dataset.nav)){toast("Цей розділ недоступний для вибраної ролі.",true);return}currentPage=nav.dataset.nav;draw();closeMenu();return}
    const btn=e.target.closest("[data-page]");if(btn){if(!canVisitPage(btn.dataset.page)){toast("Цей розділ недоступний для вибраної ролі.",true);return}currentPage=btn.dataset.page;const more=document.querySelector(".nav-more");if(more.contains(btn))more.open=false;draw();closeMenu();return}
    const el=e.target.closest("[data-action]");if(!el||el.classList.contains("modal-backdrop")&&e.target!==el)return;const action=el.dataset.action,id=el.dataset.id;
    if(el.id==="notificationPermission"){
      if("Notification" in window){
        Notification.requestPermission().then(permission=>{
          toast(permission==="granted"?"Сповіщення дозволено":"Сповіщення не дозволено",permission!=="granted");
        });
      }else{
        toast("Notification API не підтримується у цьому браузері.",true);
      }
      return;
    }
    if(action==="copy-guest-link"){
      const link=document.getElementById("guestLinkValue")?.textContent||"https://maxvojchuk.github.io/Sklad-ua/guest.html";
      navigator.clipboard?.writeText(link).then(()=>toast("Посилання скопійовано")).catch(()=>toast("Не вдалося скопіювати посилання.",true));
      return;
    }
    if(action==="print-guest-link"){
      const area=document.getElementById("printArea");
      area.innerHTML=`<h1>Склад.ua — гостьова сторінка</h1><img src="./standalone/img/guest-link-qr.svg" alt="QR-код" width="174" height="174"><p>https://maxvojchuk.github.io/Sklad-ua/guest.html</p>`;
      window.print();
      return;
    }
    if(action==="open-login"){Auth.openLoginModal(()=>{state.role=Auth.getRole();if(state.role==="employee"||state.role==="admin")currentPage="dashboard";draw();toast("Вхід виконано.")});return}
    if(action==="logout"){Auth.logout();state.role="guest";currentPage="catalog";closeModal();draw();toast("Сесію завершено.");return}
    if(action==="open-accounts"){Auth.openAccountsModal(()=>draw());return}
    if(action==="change-admin-password"){Auth.openChangeAdminPasswordModal(()=>toast("Пароль адміністратора змінено."));return}
    if(action==="change-employee-password"){Auth.openChangeEmployeePasswordModal(()=>toast("Пароль змінено."));return}
    if(!canUseAction(action)){toast("Ця дія доступна лише адміністратору.",true);return}
    if(action==="new-document")openDocument();
    else if(action==="edit-document")openDocument(id);
    else if(action==="new-order")openOrder();
    else if(action==="edit-product")openProduct(id);
    else if(action==="view-product")showProductDetails(id);
    else if(action==="add-to-cart"){if(overlay.contains(el))closeModal();addToCart(id)}
    else if(action==="remove-cart-item"){state.cart=state.cart.filter(item=>item.productId!==Number(id));persist();draw();toast("Товар видалено з кошика.")}
    else if(action==="clear-cart"){if(confirm("Очистити весь кошик?")){state.cart=[];persist();draw();toast("Кошик очищено.")}}
    else if(action==="catalog-page"){catalogFilter.page=Number(el.dataset.pageIndex)||1;draw()}
    else if(action==="start-camera")startCamera()
    else if(action==="clear-scans"){state.scanQueue=[];recordAudit("Очищення сканера","Список сканування очищено");persist();renderScanQueue()}
    else if(action==="remove-scan"){state.scanQueue.splice(Number(el.dataset.index),1);persist();renderScanQueue()}
    else if(action==="create-scan-product"){stopCamera();openProduct(null,el.dataset.barcode)}
    else if(action==="scan-to-document"){
      if(state.scanQueue.some(item=>!product(item.productId))){toast("Створіть товар для невідомих штрихкодів перед створенням документа.",true);return}
      pendingDocumentItems=state.scanQueue.map(item=>({productId:item.productId,qty:item.qty,price:product(item.productId).price}));
      pendingFromScanner=true;currentPage="documents";draw();openDocument();
    }
    else if(action==="edit-category")openCategory(el.dataset.index)
    else if(action==="delete-category"){
      const index=Number(el.dataset.index),name=state.categories[index];
      if(name===undefined)return;
      if(state.products.some(p=>p.category===name)){toast("Спочатку перемістіть або видаліть усі товари цієї категорії.",true);return}
      if(confirm(`Видалити категорію «${name}»?`)){state.categories.splice(index,1);recordAudit("Видалення категорії",name);persist();draw();toast("Категорію видалено")}
    }
    else if(action==="add-document-line"){overlay.querySelector("#documentLines").insertAdjacentHTML("beforeend",documentLineMarkup());updateDocumentDraftTotal()}
    else if(action==="remove-document-line"){if(overlay.querySelectorAll(".document-line").length<=1){toast("У документі має залишитися хоча б одна позиція.",true);return}el.closest(".document-line").remove();updateDocumentDraftTotal()}
    else if(action==="add-order-line"){overlay.querySelector("#orderLines").insertAdjacentHTML("beforeend",orderLineMarkup());updateOrderDraftTotal()}
    else if(action==="remove-order-line"){if(overlay.querySelectorAll(".order-line").length<=1){toast("У замовленні має залишитися хоча б одна позиція.",true);return}el.closest(".order-line").remove();updateOrderDraftTotal()}
    else if(action==="edit-party")openParty(id);
    else if(action==="close-modal")closeModal();
    else if(action==="post-document")postDocument(id);
    else if(action==="cancel-document")cancelDocument(id);
    else if(action==="print-document")printDocument(id);
    else if(action==="print-label")printProductLabel(id);
    else if(action==="view-order")showOrderDetails(id);
    else if(action==="print-order")printOrder(id);
    else if(action==="view-document")showDocumentDetails(id);
    else if(action==="accept-order")updateOrder(id,"Прийняте");
    else if(action==="ship-order")updateOrder(id,"Відвантажене");
    else if(action==="cancel-order")updateOrder(id,"Скасоване");
    else if(action==="delete-party"){const p=party(id);if(p&&state.documents.some(doc=>Number(doc.party)===p.id)){toast("Не можна видалити контрагента, на якого посилаються документи.",true);return}if(p&&confirm(`Видалити контрагента «${p.name}»?`)){(async()=>{if(Cloud.isReady()){try{await Cloud.deleteCounterparty(Number(id))}catch(error){toast(error.message||"Не вдалося видалити контрагента.",true);return}}state.counterparties=state.counterparties.filter(x=>x.id!==Number(id));recordAudit("Видалення контрагента",p.name);persist();draw();toast("Контрагента видалено")})()}}
    else if(action.startsWith("export-"))doExport(action);
    else if(action==="backup"){exportFile("warehouse-backup.json",JSON.stringify(state,null,2),"application/json;charset=utf-8")}
    else if(action==="import-backup")document.getElementById("backupFile").click();
    else if(action==="reset"){if(confirm("Відновити початкові демодані? Поточні локальні зміни буде замінено.")){state=initialState();persist();draw();toast("Демодані відновлено")}}
  });
  document.addEventListener("input",e=>{
    if(e.target.id==="productSearch"){
      productFilter.q=e.target.value;const cursor=e.target.selectionStart;draw();const input=document.getElementById("productSearch");input.focus();input.setSelectionRange(cursor,cursor);
    }else if(e.target.id==="catalogSearch"){
      catalogFilter.q=e.target.value;catalogFilter.page=1;const cursor=e.target.selectionStart;draw();const input=document.getElementById("catalogSearch");input.focus();input.setSelectionRange(cursor,cursor);
    }else if(e.target.id==="orderSearch"){
      orderSearch=e.target.value;draw();
    }else if(e.target.closest("#orderLines"))updateOrderDraftTotal();
  });
  document.addEventListener("change",e=>{
    if(e.target.id==="categoryFilter"){productFilter.category=e.target.value;draw()}
    if(e.target.id==="stockFilter"){productFilter.stock=e.target.value;draw()}
    if(e.target.id==="catalogCategoryFilter"){catalogFilter.category=e.target.value;catalogFilter.page=1;draw()}
    if(e.target.id==="catalogAvailability"){catalogFilter.availability=e.target.value;catalogFilter.page=1;draw()}
    if(e.target.id==="catalogSort"){catalogFilter.sort=e.target.value;catalogFilter.page=1;draw()}
    if(e.target.id==="orderFilter"){orderFilter=e.target.value;draw()}
    if(e.target.matches("[data-cart-qty]")){
      const item=state.cart.find(entry=>entry.productId===Number(e.target.dataset.cartQty)),p=product(e.target.dataset.cartQty),qty=Number(e.target.value);
      if(!item||!p||!Number.isFinite(qty)||qty<=0){toast("Вкажіть коректну кількість.",true);draw();return}
      if(qty>p.qty){toast(`На складі доступно ${number(p.qty)} ${p.unit}.`,true);draw();return}
      item.qty=qty;persist();draw();
    }
    if(e.target.matches("[data-scan-qty]")){
      const item=state.scanQueue[Number(e.target.dataset.scanQty)],qty=Number(e.target.value);
      if(!item||!Number.isFinite(qty)||qty<=0){toast("Вкажіть кількість більше нуля.",true);draw();return}
      item.qty=qty;persist();
    }
    if(e.target.closest("#orderLines"))updateOrderDraftTotal();
    if(e.target.closest("#documentLines"))updateDocumentDraftTotal();
    if(e.target.id==="backupFile"&&e.target.files[0]){
      const file=e.target.files[0],reader=new FileReader();
      reader.onload=()=>{try{const data=JSON.parse(String(reader.result));state=normalizeState(data);recordAudit("Відновлення копії","Дані імпортовано з JSON-файлу");persist();draw();toast("Резервну копію відновлено")}catch(err){toast(`Не вдалося імпортувати файл: ${err.message||"перевірте формат копії."}`,true)}e.target.value=""};
      reader.onerror=()=>toast("Не вдалося прочитати файл резервної копії.",true);reader.readAsText(file);
    }
  });
  document.getElementById("menuToggle").addEventListener("click",()=>{
    const open=document.getElementById("sidebar").classList.toggle("open");
    document.getElementById("menuToggle").setAttribute("aria-expanded",String(open));
    document.getElementById("menuToggle").setAttribute("aria-label",open?"Закрити меню":"Відкрити меню");
  });
  document.getElementById("authButton").addEventListener("click",()=>{
    if(Auth.getRole()==="guest"){
      Auth.openLoginModal(()=>{state.role=Auth.getRole();currentPage=state.role==="employee"||state.role==="admin"?"dashboard":"catalog";draw();toast("Вхід виконано.")});
    }else{
      Auth.logout();state.role="guest";currentPage="catalog";draw();toast("Сесію завершено.");
    }
  });
  document.addEventListener("keydown",e=>{
    if(e.key!=="Escape")return;
    if(overlay.firstElementChild){closeModal();return}
    if(document.getElementById("sidebar").classList.contains("open"))closeMenu();
  });
  Auth.setRoleChangeHandler(()=>{
    state.role=Auth.getRole();
    if(state.role==="guest"&&!canVisitPage(currentPage))currentPage="catalog";
    draw();
  });
  Auth.startActivityWatcher(()=>{
    state.role="guest";currentPage="catalog";draw();toast("Сесію завершено через неактивність.");
  });
  persist();draw();
  Cloud.init().then(cloudReady=>{
    if(!cloudReady&&!Auth.hasAdminPassword())Auth.openAdminSetupModal(()=>{state.role=Auth.getRole();draw();toast("Пароль адміністратора налаштовано.")});
  });
})();
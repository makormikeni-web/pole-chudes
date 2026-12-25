(() => {
  "use strict";

  const SECTORS = [100,150,200,250,300,"БАНКРОТ",350,400,450,500,550,600,"+",650,700,750,800,900,1000,1500,2000];
  const palette = ["#f3bf4c","#ef704d","#e9d84c","#ed5181","#45c6ae","#526fe4","#ed9d39","#4bc1db","#dd4fc0","#71bb50","#fa795c","#7759d5","#48b9a2","#e3aa42","#4e81db","#e45c61","#47b8d3","#aa60d2","#e79b38","#efb047","#55bc73"];
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  let roomCode = (params.get("room") || "").toUpperCase();
  let hostToken = params.get("host") || "";
  let playerId = "";
  let playerToken = "";
  let playerName = "";
  let state = null;
  let socket = null;
  let reconnectTimer = null;
  let animationFrame = 0;
  let currentSpinId = "";
  let wheelReady = false;
  let lastResolvedResultId = "";
  let firstState = true;
  let serverClockOffset = 0;
  let audioEnabled = localStorage.getItem("pc-sound") !== "off";
  let audioContext = null;
  let toastTimer;
  let draftOrder = null;
  const localKey = (suffix) => `pole-chudes:${roomCode}:${suffix}`;

  function show(view) {
    ["homeView","joinView","gameView"].forEach((id) => $(id).classList.toggle("hidden", id !== view));
  }
  function toast(message) {
    const node = $("toast");
    node.textContent = message;
    node.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove("show"), 2800);
  }
  async function api(url, options = {}) {
    const headers = {"Content-Type":"application/json", ...(options.headers || {})};
    if (hostToken) headers.Authorization = `Bearer ${hostToken}`;
    const response = await fetch(url, {...options, headers});
    if (!response.ok) {
      let message = await response.text();
      try { message = JSON.parse(message).message || message; } catch {}
      throw new Error(message || `Ошибка сервера (${response.status})`);
    }
    return response.json();
  }
  function initAudio() {
    if (!audioContext) {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (AudioContext) audioContext = new AudioContext();
    }
    if (audioContext?.state === "suspended") audioContext.resume();
  }
  function tone(frequency, duration = .09, type = "sine", volume = .045, endFrequency = null) {
    if (!audioEnabled) return;
    initAudio();
    if (!audioContext) return;
    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();
    oscillator.type = type;
    oscillator.frequency.setValueAtTime(frequency, audioContext.currentTime);
    if (endFrequency) oscillator.frequency.exponentialRampToValueAtTime(endFrequency, audioContext.currentTime + duration);
    gain.gain.setValueAtTime(volume, audioContext.currentTime);
    gain.gain.exponentialRampToValueAtTime(.001, audioContext.currentTime + duration);
    oscillator.connect(gain); gain.connect(audioContext.destination);
    oscillator.start(); oscillator.stop(audioContext.currentTime + duration);
  }
  function updateSoundButton() {
    $("soundToggle").textContent = audioEnabled ? "🔊" : "🔇";
    $("soundToggle").setAttribute("aria-label", audioEnabled ? "Выключить звук" : "Включить звук");
  }
  function drawWheel() {
    const canvas = $("wheelCanvas");
    const box = canvas.getBoundingClientRect();
    if (!box.width) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const size = Math.round(box.width * dpr);
    canvas.width = size; canvas.height = size;
    const ctx = canvas.getContext("2d");
    const center = size / 2, radius = size / 2;
    const slice = Math.PI * 2 / SECTORS.length;
    ctx.clearRect(0,0,size,size);
    SECTORS.forEach((value, i) => {
      const start = -Math.PI / 2 + i * slice;
      const end = start + slice;
      ctx.beginPath(); ctx.moveTo(center,center); ctx.arc(center,center,radius-1,start,end); ctx.closePath();
      const isBankrupt = value === "БАНКРОТ";
      ctx.fillStyle = isBankrupt ? "#11131b" : palette[i]; ctx.fill();
      ctx.strokeStyle = "rgba(255,244,211,.62)"; ctx.lineWidth = Math.max(1, dpr * .8); ctx.stroke();
      const angle = start + slice / 2;
      ctx.save(); ctx.translate(center,center); ctx.rotate(angle);
      ctx.textAlign = "right"; ctx.textBaseline = "middle";
      ctx.fillStyle = isBankrupt ? "#fff" : "#101d34";
      const cssFontSize = isBankrupt ? 8 : value === "+" ? 17 : Math.max(11, Math.min(16, box.width * .035));
      ctx.font = `900 ${cssFontSize * dpr}px Manrope, sans-serif`;
      ctx.shadowColor = isBankrupt ? "#fff8" : "#fff8";
      ctx.shadowBlur = dpr * .8;
      ctx.fillText(String(value), radius * .86, 0);
      ctx.restore();
    });
    const gradient = ctx.createRadialGradient(center,center,0,center,center,radius*.98);
    gradient.addColorStop(.78,"rgba(255,255,255,0)");
    gradient.addColorStop(1,"rgba(255,247,205,.36)");
    ctx.fillStyle = gradient; ctx.fillRect(0,0,size,size);
    wheelReady = true;
  }
  function easeInOutCubic(t) { return t < .5 ? 4*t*t*t : 1 - Math.pow(-2*t + 2, 3)/2; }
  function serverNow() { return Date.now() + serverClockOffset; }
  function angleAt(spin, time) {
    const progress = Math.max(0, Math.min(1, (time - spin.started_at) / spin.duration));
    return spin.from_rotation + (spin.target_rotation - spin.from_rotation) * easeInOutCubic(progress);
  }
  function animateSpin(spin) {
    cancelAnimationFrame(animationFrame);
    currentSpinId = spin.id;
    const wheel = $("wheel");
    const begin = () => {
      const tickStep = 360 / SECTORS.length;
      let ticked = Math.floor(angleAt(spin, serverNow()) / tickStep);
      const frame = () => {
        const now = serverNow();
        const angle = angleAt(spin, now);
        wheel.style.transform = `rotate(${angle}deg)`;
        const currentTick = Math.floor(angle / tickStep);
        if (currentTick !== ticked) {
          // A single short click is enough even if a background tab skipped frames.
          tone(650, .035, "triangle", .025);
          ticked = currentTick;
        }
        if (now < spin.started_at + spin.duration) animationFrame = requestAnimationFrame(frame);
        else wheel.style.transform = `rotate(${spin.target_rotation}deg)`;
      };
      animationFrame = requestAnimationFrame(frame);
    };
    const wait = spin.started_at - serverNow();
    wheel.style.transform = `rotate(${angleAt(spin, Math.max(serverNow(), spin.started_at))}deg)`;
    if (wait > 0) setTimeout(begin, wait); else begin();
    tone(180, 1.1, "sawtooth", .018, 520);
  }
  function confetti() {
    const colors = ["#ffd166","#55d6be","#e85d75","#7da7ff","#fff2b0"];
    for (let i=0;i<65;i++) {
      const piece = document.createElement("i");
      piece.style.cssText = `position:fixed;z-index:9;top:-12px;left:${Math.random()*100}vw;width:${5+Math.random()*6}px;height:${8+Math.random()*8}px;background:${colors[i%colors.length]};border-radius:2px;pointer-events:none;animation:confetti-fall ${2.4+Math.random()*2}s linear forwards;--drift:${Math.random()*180-90}px`;
      document.body.appendChild(piece);
      setTimeout(() => piece.remove(), 4800);
    }
  }
  function celebrate(result) {
    if (!result.correct) {
      tone(300,.16,"triangle",.04,220);
      toast("Неверно — баллы не изменились, ход переходит дальше");
    } else if (result.sector === "БАНКРОТ") {
      $("bankruptFlash").classList.remove("hidden");
      setTimeout(() => $("bankruptFlash").classList.add("hidden"), 2300);
      tone(280,.5,"sawtooth",.08,65);
      toast(`БАНКРОТ! ${result.player_name} теряет все очки!`);
    } else {
      tone(740,.2,"sine",.06,1100);
      if (Number(result.delta) >= 1000) { confetti(); tone(880,.3,"triangle",.06,1450); }
      toast(`${result.player_name} — ${result.sector === "+" ? "+500 очков" : `+${result.delta} очков`}`);
    }
  }
  function playerById(id) { return state?.players.find((player) => player.id === id); }
  function renderScores() {
    const list = $("scoreList");
    list.replaceChildren();
    $("playerCount").textContent = state.players.length;
    $("emptyScores").classList.toggle("hidden", state.players.length > 0);
    const sorted = [...state.players].sort((a,b) => state.players.indexOf(a) - state.players.indexOf(b));
    sorted.forEach((player,index) => {
      const row = document.createElement("li");
      row.className = `score-row${player.id === state.current_player_id && state.status === "playing" ? " active" : ""}`;
      const rank = document.createElement("span"); rank.className="player-rank"; rank.textContent=String(index+1).padStart(2,"0");
      const name = document.createElement("span"); name.className="player-name"; name.textContent=player.name;
      const score = document.createElement("span"); score.className="player-score"; score.textContent=Number(player.score).toLocaleString("ru-RU");
      row.append(rank,name,score);
      if (player.id === state.current_player_id && state.status === "playing") { const marker=document.createElement("span");marker.className="active-mark";marker.textContent="ХОД";row.append(marker); }
      list.append(row);
    });
  }
  function renderQueue() {
    const list = $("queueList");
    list.replaceChildren();
    const order = draftOrder || state.queue;
    order.forEach((id,index) => {
      const player = playerById(id); if (!player) return;
      const row = document.createElement("li");
      row.className=`queue-row${id===state.current_player_id?" current":""}`;
      const position=document.createElement("span");position.className="queue-position";position.textContent=`${index+1}.`;
      const name=document.createElement("span");name.className="queue-name";name.textContent=player.name;
      row.append(position,name);
      if (hostToken) {
        const controls=document.createElement("span");controls.className="reorder-controls";
        for (const [label,delta] of [["↑",-1],["↓",1]]) {
          const button=document.createElement("button");button.type="button";button.textContent=label;button.setAttribute("aria-label",`${label==="↑"?"Выше":"Ниже"}: ${player.name}`);
          button.disabled=!!state.spin||!!state.pending_answer||index+delta<0||index+delta>=order.length;
          button.addEventListener("click",()=>{const next=[...(draftOrder||state.queue)];[next[index],next[index+delta]]=[next[index+delta],next[index]];draftOrder=next;renderQueue();$("saveOrder").classList.remove("hidden");});
          controls.append(button);
        }
        row.append(controls);
      }
      list.append(row);
    });
  }
  function renderHost() {
    $("hostPanel").classList.toggle("hidden", !hostToken);
    $("hostLobbyActions").classList.toggle("hidden", !hostToken || state.status!=="lobby");
    $("hostAnswerActions").classList.toggle("hidden", !hostToken);
    $("hostAnswerPrompt").textContent=state.pending_answer
      ? "Ответ игрока: отметьте результат"
      : state.status==="lobby"
        ? "Кнопки ответа активируются после начала игры"
        : "Отметьте ответ после остановки барабана";
    if (!hostToken) return;
    $("hostRoomCode").textContent=roomCode;
    $("hostGameActions").classList.toggle("hidden",state.status!=="playing");
    document.querySelector('[data-host-action="pause"]').classList.toggle("hidden",state.paused);
    document.querySelector('[data-host-action="resume"]').classList.toggle("hidden",!state.paused);
    document.querySelector('[data-host-action="next"]').disabled=!!state.spin||!!state.pending_answer;
    const select=$("targetPlayer"), prior=select.value;
    select.replaceChildren();
    const empty=document.createElement("option");empty.value="";empty.textContent="Выберите игрока";select.append(empty);
    state.players.forEach((player)=>{const option=document.createElement("option");option.value=player.id;option.textContent=player.name;select.append(option);});
    if(state.players.some(p=>p.id===prior))select.value=prior;
    renderQueue();
    $("saveOrder").classList.toggle("hidden",!draftOrder);
    const history=$("historyList"); history.replaceChildren();
    $("emptyHistory").classList.toggle("hidden",state.history.length>0);
    state.history.slice(0,8).forEach((item)=>{
      const li=document.createElement("li");li.className="history-item";
      const text=document.createElement("span");text.textContent=`${item.player_name} — `;
      const result=document.createElement("b");result.textContent=!item.correct?"Неверно":item.sector==="+"?"+500":item.sector==="БАНКРОТ"?"БАНКРОТ":`+${item.sector}`;
      const time=document.createElement("span");time.className="history-time";time.textContent=new Date(item.at).toLocaleTimeString("ru-RU",{hour:"2-digit",minute:"2-digit"});
      li.append(text,result,time);history.append(li);
    });
    $("addQueue").disabled=!select.value||state.queue.includes(select.value);
    ["saveOrder","chooseTurn","removePlayer","endGame","newGame"]
      .forEach((id)=>$(id).disabled=!!state.spin||!!state.pending_answer);
    ["scoreAmount","zeroPlayer","resetScores"].forEach((id)=>$(id).disabled=!!state.spin);
    document.querySelectorAll(".score-tools button").forEach((button)=>button.disabled=!!state.spin);
    document.querySelectorAll("[data-answer]").forEach((button)=>button.disabled=!state.pending_answer);
  }
  function render() {
    if (!state) return;
    if (!wheelReady) drawWheel();
    document.title=`Поле чудес · ${roomCode}`;
    $("roomBadge").textContent=hostToken?"ПУЛЬТ ВЕДУЩЕГО":"ЭКРАН ИГРОКА";
    $("roomBadge").classList.remove("hidden");
    $("roomFooterCode").textContent=roomCode;
    $("soundToggle").classList.remove("hidden");
    $("stageLabel").textContent=state.status==="lobby"?"ЗАЛ ОЖИДАНИЯ":state.status==="ended"?"ИГРА ЗАВЕРШЕНА":state.paused?"ПАУЗА":"ИГРА ИДЁТ";
    const current=playerById(state.current_player_id);
    const next=playerById(state.next_player_id);
    if(state.status==="lobby") $("stageMessage").textContent="Ожидаем начала игры";
    else if(state.status==="ended") $("stageMessage").textContent="Спасибо за игру!";
    else if(state.spin) $("stageMessage").textContent=`Крутит барабан: ${state.spin.player_name}`;
    else if(state.pending_answer) $("stageMessage").textContent="Ведущий оценивает ответ";
    else $("stageMessage").textContent=current?`Сейчас ходит: ${current.name}`:"Ожидаем игроков в очереди";
    $("turnText").textContent=state.status==="playing"?(state.spin?`${state.spin.player_name} крутит барабан${next?` · следующий: ${next.name}`:""}`:state.pending_answer?`Ответ игрока ${state.pending_answer.player_name} — ждём решения ведущего`:current?`Сейчас ходит: ${current.name}${next?` · следующий: ${next.name}`:""}`:"Ведущий формирует очередь"):state.status==="lobby"?"Ожидаем начала игры":state.status==="ended"?"Игра завершена":"Игра на паузе";
    const canSpin=!!playerId&&state.status==="playing"&&!state.paused&&!state.spin&&!state.pending_answer&&state.current_player_id===playerId;
    $("spinButton").classList.toggle("hidden",!playerId||state.status!=="playing");
    $("spinButton").disabled=!canSpin;
    $("waitingText").classList.toggle("hidden",state.status==="playing"&&!state.paused&&!state.pending_answer);
    $("waitingText").textContent=state.pending_answer?"Ожидаем, когда ведущий отметит ответ":state.status==="lobby"?"Поделитесь ссылкой и дождитесь игроков":state.status==="ended"?"Ведущий может начать новую игру":"";
    $("pausedNotice").classList.toggle("hidden",!state.paused);
    if(state.pending_answer){
      $("resultBanner").textContent=`Выпало: ${state.pending_answer.sector} — ожидаем решения ведущего`;
      $("resultBanner").classList.remove("hidden");
    } else if(state.last_result){
      const r=state.last_result;
      $("resultBanner").textContent=!r.correct?`${r.player_name} — неверно, очки не изменились`:r.sector==="БАНКРОТ"?`БАНКРОТ! ${r.player_name} теряет все очки!`:`${r.player_name} — ${r.sector==="+"?"+500 очков":`${r.sector} очков`}`;
      $("resultBanner").classList.remove("hidden");
    } else $("resultBanner").classList.add("hidden");
    if(state.spin&&state.spin.id!==currentSpinId) animateSpin(state.spin);
    else if(!state.spin&&state.wheel_rotation!==undefined){cancelAnimationFrame(animationFrame);$("wheel").style.transform=`rotate(${state.wheel_rotation}deg)`;currentSpinId="";}
    renderScores();renderHost();
  }
  function onState(nextState) {
    const isInitial=firstState;
    if(Number.isFinite(nextState.server_time))serverClockOffset=nextState.server_time-Date.now();
    state=nextState;
    if(isInitial){firstState=false;}
    else if(state.last_result?.id&&state.last_result.resolved_at&&state.last_result.id!==lastResolvedResultId)celebrate(state.last_result);
    if(state.last_result?.resolved_at)lastResolvedResultId=state.last_result.id;
    render();
  }
  function connectSocket() {
    clearTimeout(reconnectTimer);
    if(!roomCode||(hostToken===""&&!playerId))return;
    const protocol=location.protocol==="https:"?"wss:":"ws:";
    socket=new WebSocket(`${protocol}//${location.host}/ws/${roomCode}`);
    socket.onopen=()=>socket.send(JSON.stringify(hostToken?{role:"host",token:hostToken}:{role:"player",player_token:playerToken}));
    socket.onmessage=(event)=>{try{const message=JSON.parse(event.data);if(message.type==="state")onState(message.state);}catch{}};
    socket.onclose=()=>{reconnectTimer=setTimeout(connectSocket,1800);};
    socket.onerror=()=>socket.close();
  }
  async function enterRoom(code) {
    roomCode=code.toUpperCase();
    if(!/^[A-Z2-9]{5}$/.test(roomCode))throw new Error("Проверьте код комнаты — нужно 5 символов");
    const room=await api(`/api/rooms/${roomCode}/state`);
    params.set("room",roomCode);history.replaceState(null,"",`/?${params.toString()}`);
    $("joinRoomCode").textContent=roomCode;
    show("joinView");
    const savedToken=localStorage.getItem(localKey("player_token"));
    const savedName=localStorage.getItem(localKey("name"));
    if(savedToken&&savedName){
      playerToken=savedToken;playerName=savedName;
      try{
        const result=await api(`/api/rooms/${roomCode}/join`,{method:"POST",body:JSON.stringify({name:playerName,player_token:playerToken})});
        playerId=result.player_id;playerToken=result.player_token;
        localStorage.setItem(localKey("player_token"),playerToken);
        state=result.state;show("gameView");render();connectSocket();
      }catch{localStorage.removeItem(localKey("player_token"));localStorage.removeItem(localKey("player"));localStorage.removeItem(localKey("name"));playerId="";playerToken="";}
    }
  }
  async function hostCommand(action, extra={}) {
    try { await api(`/api/rooms/${roomCode}/host`,{method:"POST",body:JSON.stringify({action,...extra})}); }
    catch(error){toast(error.message);}
  }
  function selectedPlayer() {
    if(!$("targetPlayer").value){toast("Сначала выберите игрока");return null;}
    return $("targetPlayer").value;
  }
  async function copyText(text, message="Ссылка скопирована") {
    try{await navigator.clipboard.writeText(text);}catch{
      const input=document.createElement("textarea");input.value=text;document.body.append(input);input.select();document.execCommand("copy");input.remove();
    }
    toast(message);
  }

  $("playerMode").addEventListener("click",()=>{$("playerEntry").classList.toggle("hidden");$("hostEntry").classList.add("hidden");$("homeError").classList.add("hidden");});
  $("hostMode").addEventListener("click",()=>{$("hostEntry").classList.toggle("hidden");$("playerEntry").classList.add("hidden");$("homeError").classList.add("hidden");});
  $("joinByCode").addEventListener("click",async()=>{try{await enterRoom($("roomCodeInput").value.trim());}catch(e){$("homeError").textContent=e.message;$("homeError").classList.remove("hidden");}});
  $("roomCodeInput").addEventListener("keydown",(e)=>{if(e.key==="Enter")$("joinByCode").click();});
  $("createRoom").addEventListener("click",async()=>{
    const button=$("createRoom");button.disabled=true;
    try{const response=await api("/api/rooms",{method:"POST",body:"{}"});localStorage.setItem(`pole-chudes:${response.code}:host`,response.host_token);location.href=`/?room=${response.code}&host=${encodeURIComponent(response.host_token)}`;}
    catch(e){$("homeError").textContent=e.message;$("homeError").classList.remove("hidden");button.disabled=false;}
  });
  $("joinForm").addEventListener("submit",async(event)=>{
    event.preventDefault();
    const name=$("playerName").value.trim();
    try{
      const savedToken=localStorage.getItem(localKey("player_token"));
      const result=await api(`/api/rooms/${roomCode}/join`,{method:"POST",body:JSON.stringify({name,player_token:savedToken||undefined})});
      playerId=result.player_id;playerToken=result.player_token;playerName=name;
      localStorage.setItem(localKey("player_token"),playerToken);localStorage.setItem(localKey("name"),name);
      state=result.state;show("gameView");render();connectSocket();
    }catch(error){$("joinError").textContent=error.message;$("joinError").classList.remove("hidden");}
  });
  $("spinButton").addEventListener("click",async()=>{
    if($("spinButton").disabled)return;
    $("spinButton").disabled=true;
    try{const result=await api(`/api/rooms/${roomCode}/spin`,{method:"POST",body:JSON.stringify({player_token:playerToken})});if(!state?.spin)animateSpin(result.spin);}
    catch(error){toast(error.message);}
  });
  $("soundToggle").addEventListener("click",()=>{audioEnabled=!audioEnabled;localStorage.setItem("pc-sound",audioEnabled?"on":"off");updateSoundButton();if(audioEnabled){initAudio();tone(600,.08);}});
  $("copyInvite").addEventListener("click",()=>copyText(`${location.origin}/?room=${roomCode}`));
  $("copyHostLink").addEventListener("click",()=>copyText(
    `${location.origin}/?room=${roomCode}&host=${encodeURIComponent(hostToken)}`,
    "Секретная ссылка скопирована — не отправляйте её игрокам",
  ));
  document.querySelectorAll("[data-answer]").forEach((button)=>button.addEventListener("click",()=>{
    hostCommand("answer",{correct:button.dataset.answer==="correct"});
  }));
  document.querySelectorAll("[data-host-action]").forEach((button)=>button.addEventListener("click",async()=>{
    const action=button.dataset.hostAction;
    if(action==="start"&&state.players.length===0){toast("Сначала дождитесь хотя бы одного игрока");return;}
    if(action==="next"&&!confirm("Передать ход следующему игроку?"))return;
    await hostCommand(action);
  }));
  $("saveOrder").addEventListener("click",async()=>{if(draftOrder){await hostCommand("reorder",{order:draftOrder});draftOrder=null;renderHost();}});
  $("chooseTurn").addEventListener("click",async()=>{const id=selectedPlayer();if(id)await hostCommand("set_turn",{player_id:id});});
  $("addQueue").addEventListener("click",async()=>{const id=selectedPlayer();if(id)await hostCommand("add_to_queue",{player_id:id});});
  document.querySelectorAll("[data-score-action]").forEach((button)=>button.addEventListener("click",async()=>{
    const id=selectedPlayer();if(!id)return;
    const amount=Number($("scoreAmount").value);
    if(!Number.isInteger(amount)||amount<0||amount>1_000_000){toast("Введите целое число от 0 до 1 000 000");return;}
    await hostCommand(button.dataset.scoreAction,{player_id:id,amount});
  }));
  $("zeroPlayer").addEventListener("click",async()=>{const id=selectedPlayer();const p=id&&playerById(id);if(p&&confirm(`Обнулить счёт игрока ${p.name}?`))await hostCommand("zero_player",{player_id:id});});
  $("removePlayer").addEventListener("click",async()=>{const id=selectedPlayer();const p=id&&playerById(id);if(p&&confirm(`Удалить игрока ${p.name} из комнаты?`))await hostCommand("remove_player",{player_id:id});});
  $("resetScores").addEventListener("click",async()=>{if(confirm("Сбросить очки всех игроков?"))await hostCommand("reset_scores");});
  $("endGame").addEventListener("click",async()=>{if(confirm("Завершить игру для всех участников?"))await hostCommand("end");});
  $("newGame").addEventListener("click",async()=>{if(confirm("Начать новую игру? Все очки и история ходов будут сброшены."))await hostCommand("new_game");});
  window.addEventListener("resize",drawWheel);

  updateSoundButton();
  drawWheel();
  if(roomCode){
    if(!hostToken)hostToken=localStorage.getItem(localKey("host"))||"";
    if(hostToken){
      localStorage.setItem(localKey("host"),hostToken);
      history.replaceState(null,"",`/?room=${roomCode}`);
      $("joinRoomCode").textContent=roomCode;show("gameView");
      api(`/api/rooms/${roomCode}/host-check`).then(()=>api(`/api/rooms/${roomCode}/state`)).then((fresh)=>{state=fresh;firstState=false;lastResolvedResultId=fresh.last_result?.resolved_at?fresh.last_result.id:"";render();connectSocket();}).catch(()=>{show("homeView");$("homeError").textContent="Ссылка ведущего недействительна или комната не найдена";$("homeError").classList.remove("hidden");});
    }else{
      enterRoom(roomCode).catch((e)=>{show("homeView");$("homeError").textContent=e.message;$("homeError").classList.remove("hidden");});
    }
  }else show("homeView");
})();

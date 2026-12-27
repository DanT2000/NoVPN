// Добавить/убрать людей в работающем Xray БЕЗ его перезапуска (1.10.0).
//
// Раньше каждая выдача и каждый отзыв ключа делали `docker restart amnezia-xray` — у всех,
// кто в этот момент сидел на сервере, рвались соединения: обновил подписку один человек, а
// ответ Claude оборвался у другого. Xray умеет менять список людей на ходу (HandlerService:
// `xray api adu` / `rmu`), файл server.json при этом правим тоже — чтобы после перезагрузки
// сервера всё было на месте. Перезапуск остался запасным путём: первый раз на сервере
// (включить HandlerService), чужая версия Xray или отказ самого API.

/** Правка server.json (python3; argv: путь, куда писать новый, файл для adu, файл со списком
 *  для rmu, образ контейнера, образ с проверенным API, запрос base64). Печатает:
 *    SAME — менять нечего;
 *    HOT <тег> <добавить> <убрать> — хватит API;
 *    RESTART — нужен перезапуск (впервые включаем API, правим маску версии, чужой образ).
 *
 *  HandlerService включаем только на проверенной версии: в ней freedom не пускает людей на
 *  внутренние адреса (127.0.0.1:10085), в старых это не гарантировано. */
export const XRAY_CLIENTS_PY = `import base64,json,re,sys
p,nxt,addf,rmf,img,okimg,req=sys.argv[1:8]
req=json.loads(base64.b64decode(req).decode('utf-8'))
c=json.load(open(p,encoding='utf-8'))
ib=next((i for i in c['inbounds'] if i.get('tag')=='vless-reality'),c['inbounds'][0])
fix=False; restart=False
if not ib.get('tag'):
    ib['tag']='vless-reality'; fix=True
tag=ib['tag']
if not re.match(r'^[A-Za-z0-9_.-]+$',tag): restart=True
rs=(ib.get('streamSettings') or {}).get('realitySettings')
# minClientVer — как в шаблоне установки: старый сервер лечится при первой же правке.
if rs is not None and rs.get('minClientVer')!='1.8.2':
    rs['minClientVer']='1.8.2'; fix=True
cl=ib['settings'].setdefault('clients',[])
low=lambda v: str(v or '').lower()
rm=set(low(u) for u in req.get('remove',[]))
gone=[x for x in cl if low(x.get('id')) in rm]
cl[:]=[x for x in cl if low(x.get('id')) not in rm]
have=set(low(x.get('id')) for x in cl)
new=[]
for u in req.get('add',[]):
    if low(u['id']) in have: continue
    have.add(low(u['id']))
    x={'id':u['id'],'flow':'xtls-rprx-vision','email':u['email'],'level':0}
    cl.append(x); new.append(x)
# Xray требует уникальный email: дубли (старые базы) переименовываем.
seen=set()
for x in cl:
    e=x.get('email') or x['id']; b=e; i=1
    while e in seen:
        e=b+'-'+str(i); i+=1
    if x.get('email')!=e:
        if not any(x is n for n in new): fix=True
        x['email']=e
    seen.add(e)
if not new and not gone and not fix:
    print('SAME'); sys.exit(0)
api=c.get('api') or {}
svc=api.get('services')
door=any(i.get('tag')==api.get('tag') and i.get('port')==10085 for i in c['inbounds'])
if img!=okimg or not isinstance(svc,list) or not door:
    restart=True
elif 'HandlerService' not in svc:
    svc.append('HandlerService'); restart=True
if any(not x.get('email') for x in gone): restart=True
json.dump(c,open(nxt,'w',encoding='utf-8'),indent=2)
json.dump({'inbounds':[{'tag':tag,'listen':'0.0.0.0','port':443,'protocol':'vless','settings':{'clients':new,'decryption':'none'}}]},open(addf,'w',encoding='utf-8'))
open(rmf,'w',encoding='utf-8').write(''.join(x['email']+'\\n' for x in gone if x.get('email')))
print('RESTART' if restart or fix else 'HOT %s %d %d'%(tag,len(new),len(gone)))`;

export interface XrayClientsChange {
  add?: Array<{ id: string; email: string }>;
  remove?: string[];
}

/** Скрипт правки (без SSH — чтобы тест прогнал его кусками). Маркер XRAY_APPLY=same|hot|restart.
 *  Новый файл встаёт на место только после того, как Xray принял изменения. */
export function xrayClientsScript(change: XrayClientsChange, okImage: string): string {
  const req = Buffer.from(JSON.stringify({ add: change.add ?? [], remove: change.remove ?? [] }), 'utf8').toString('base64');
  return `set -e
XD=/opt/amnezia/xray
P=$XD/server.json; N=$XD/server.next.json; A=$XD/novpn-add.json; RMF=$XD/novpn-rm.txt
for i in $(seq 1 15); do docker exec amnezia-xray true 2>/dev/null && break; sleep 1; done
rm -f $N $A $RMF
IMG=$(docker inspect -f '{{.Config.Image}}' amnezia-xray 2>/dev/null || true)
PLAN=$(python3 - "$P" "$N" "$A" "$RMF" "$IMG" '${okImage}' '${req}' <<'PY'
${XRAY_CLIENTS_PY}
PY
)
xray_hot() {
  local TAG NADD NRM O NF
  read -r _ TAG NADD NRM <<< "$PLAN"
  if [ "$NRM" -gt 0 ]; then
    mapfile -t RM < $RMF
    O=$(timeout 40 docker exec amnezia-xray xray api rmu --server=127.0.0.1:10085 -timeout=15 -tag="$TAG" "\${RM[@]}" 2>&1) || return 1
    # «User … not found» — его уже не было в работающем Xray, тоже «убран». Именно User:
    # «handler not found» значит, что не найден сам вход, и это отказ.
    NF=$(echo "$O" | grep -cE 'User .* not found' || true)
    [ "$(( $(echo "$O" | grep -oE 'Removed [0-9]+' | grep -oE '[0-9]+' || echo 0) + NF ))" -ge "$NRM" ] || return 1
  fi
  if [ "$NADD" -gt 0 ]; then
    O=$(timeout 40 docker exec amnezia-xray xray api adu --server=127.0.0.1:10085 -timeout=15 $A 2>&1) || return 1
    echo "$O" | grep -qE "Added $NADD user" || return 1
  fi
  return 0
}
case "$PLAN" in
  SAME) MODE=same ;;
  HOT*) if xray_hot; then mv $N $P; MODE=hot; else MODE=restart; fi ;;
  RESTART) MODE=restart ;;
  *) echo "XRAY_FAIL: не удалось прочитать server.json" >&2; exit 1 ;;
esac
if [ "$MODE" = restart ]; then
  docker exec amnezia-xray xray -test -config $N >/dev/null || { rm -f $N $A $RMF; echo "XRAY_FAIL: Xray не принял новый конфиг" >&2; exit 1; }
  mv $N $P
  docker restart amnezia-xray >/dev/null
fi
rm -f $N $A $RMF
echo "XRAY_APPLY=$MODE"`;
}

# Дневные улыбки волатильности по сделкам Deribit: на каждый день и экспирацию — робастная квадратичная подгонка iv(z), z = ln(K/F)/sqrt(T).
# Только сделки 09:00–14:00 UTC, то есть до часа входа: улыбка с сделками после покупки знала бы, куда пошла цена.
# Запуск в папке, где лежит trades/. Пишет fits.pkl и fits.csv.gz (его копия хранится рядом с этим файлом).
import csv,json,gzip,glob,pickle,numpy as np,datetime as dt
YEAR=365*864e5
out=[]
for f in sorted(glob.glob('trades/*.json.gz')):
    day=f[7:17]; r=json.load(gzip.open(f))
    a=np.array([[x[0],x[1],x[2],1.0 if x[3]=='C' else 0.0,x[4],x[5],x[6]] for x in r if x[4] and x[5]],float)
    t0=dt.datetime.fromisoformat(day).replace(tzinfo=dt.timezone.utc,hour=14).timestamp()*1000
    if len(a): a=a[a[:,0]<=t0]
    if len(a)<100: continue
    for e in np.unique(a[:,1]):
        T0=(e-t0)/YEAR
        if T0<=0.3/365 or T0>200/365: continue
        q=a[a[:,1]==e]; T=(e-q[:,0])/YEAR; ok=T>0.15/365; q=q[ok]; T=T[ok]
        F=q[:,5]*np.exp(0.05*T); x=np.log(q[:,2]/F); z=x/np.sqrt(T); iv=q[:,4]/100
        # только сторона вне денег и около денег, разумный диапазон
        otm=((q[:,3]==0)&(x<0.02))|((q[:,3]==1)&(x>-0.02)); m=otm&(iv>0.05)&(iv<3)&(np.abs(z)<3)
        z,iv,w=z[m],iv[m],np.sqrt(np.minimum(q[m,6],25)+0.1)
        if len(z)<12 or z.min()>-0.15: continue
        A=np.vstack([np.ones_like(z),z,z*z]).T; W=w.copy()
        for _ in range(8):
            try: c,*_=np.linalg.lstsq(A*W[:,None],iv*W,rcond=None)
            except Exception: c=None; break
            res=iv-A@c; s=1.4826*np.median(np.abs(res))+1e-4; W=w/np.maximum(1,np.abs(res)/(1.5*s))
        if c is None: continue
        out.append((day,e,T0,c[0],c[1],c[2],len(z),float(s),float(z.min()),float(z.max())))
pickle.dump(out,open('fits.pkl','wb'))
with gzip.open('fits.csv.gz','wt',newline='') as fh:
    w=csv.writer(fh); w.writerow(['day','T','a','b','c'])
    for o in out: w.writerow([o[0],f'{o[2]:.7f}',f'{o[3]:.5f}',f'{o[4]:.5f}',f'{o[5]:.5f}'])
print('подгонок',len(out),'дней',len({o[0] for o in out}))
b=[(0.5,1.2),(1.2,2.2),(2.2,3.5),(5,10),(10,18),(22,45),(45,80),(80,130)]
for lo,hi in b:
    q=[o for o in out if lo<=o[2]*365<hi]
    if q: print(f"T {lo}-{hi} д: {len(q)} шт., σ ATM медиана {np.median([o[3] for o in q])*100:.1f}%, наклон {np.median([o[4] for o in q]):+.3f}, кривизна {np.median([o[5] for o in q]):+.3f}, разброс вокруг подгонки {np.median([o[7] for o in q])*100:.1f} п., сделок {np.median([o[6] for o in q]):.0f}")

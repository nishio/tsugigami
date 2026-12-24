// 線を CoreGraphics で 1 本のパスとして描き、区間ごとに分けて少し細く描いたものと比べる。
// 細い方にあって 1 本のパスに無い画素 = 描き落とし。3 画素以上ある線を「欠けた線」と数える。
import CoreGraphics
import Foundation
let lines=try! String(contentsOfFile:CommandLine.arguments[1],encoding:.utf8).split(separator:"\n"); let S=[3.0,5.0,10.5]
let lock=NSLock(); var bad:[String:Int]=[:],tot:[String:Int]=[:],time:[String:Double]=[:],worst:[(Int,String)]=[]
DispatchQueue.concurrentPerform(iterations:lines.count){ li in
 let a=lines[li].split(separator:" "), m="", w=Double(a[2])!; var ops:[(Character,[Double])]=[]; var i=3
 while i<a.count {let o=a[i].first!, n=o=="Q" ? 4:2; ops.append((o,a[(i+1)...(i+n)].map{Double($0)!})); i+=n+1}
 var xs:[Double]=[], ys:[Double]=[]
 for o in ops { var q=0; while q<o.1.count { xs.append(o.1[q]); ys.append(o.1[q+1]); q+=2 } }
 var mx=0, tt=0.0
 for s in S { let x0:Double=xs.min()!-w; let y0:Double=ys.min()!-w; let dx:Double=(xs.max()!+w-x0)*s; let dy:Double=(ys.max()!+w-y0)*s; let W:Int=min(4000,Int(dx)+2); let H:Int=min(4000,Int(dy)+2)
  func C(_ width:Double)->CGContext{let c=CGContext(data:nil,width:W,height:H,bitsPerComponent:8,bytesPerRow:W,space:CGColorSpaceCreateDeviceGray(),bitmapInfo:0)!;c.setFillColor(gray:1,alpha:1);c.fill(CGRect(x:0,y:0,width:W,height:H));c.setLineCap(.round);c.setLineJoin(.round);c.setLineWidth(width);c.setStrokeColor(gray:0,alpha:1);return c}
  func P(_ x:Double,_ y:Double)->CGPoint{CGPoint(x:(x-x0)*s,y:(y-y0)*s)}
  let c=C(w*s), r=C(max(0.5,w*s-2)), p=CGMutablePath(); var cur=CGPoint.zero
  func seg(_ b:CGPoint){r.move(to:cur);r.addLine(to:b);r.strokePath();cur=b}
  for (o,v) in ops { if o=="M"{cur=P(v[0],v[1]);p.move(to:cur)} else if o=="L"{let b=P(v[0],v[1]);p.addLine(to:b);seg(b)} else {let A=cur,q=P(v[0],v[1]),b=P(v[2],v[3]);p.addQuadCurve(to:b,control:q);for h in 1...8{let t=Double(h)/8,u=1-t;let k0:Double=u*u; let k1:Double=2*u*t; let k2:Double=t*t; let X:Double=k0*Double(A.x)+k1*Double(q.x)+k2*Double(b.x); let Y:Double=k0*Double(A.y)+k1*Double(q.y)+k2*Double(b.y); seg(CGPoint(x:X,y:Y))}}}
  let t0=DispatchTime.now().uptimeNanoseconds;c.addPath(p);c.strokePath();tt+=Double(DispatchTime.now().uptimeNanoseconds-t0)/1e6
  let d=c.data!.assumingMemoryBound(to:UInt8.self),e=r.data!.assumingMemoryBound(to:UInt8.self);var k=0;for j in 0..<W*H{if d[j]>170&&e[j]<40{k+=1}};mx=max(mx,k)}
 lock.lock();tot[m,default:0]+=1;time[m,default:0]+=tt;if mx>2{bad[m,default:0]+=1;worst.append((mx,"\(m) \(a[0]) z\(a[1])"))};lock.unlock()}
print("欠けた線 \(bad["",default:0]) / \(tot["",default:0])、描く時間の合計 \(Int(time["",default:0])) ms、倍率 \(S)")
for (k,n) in worst.sorted(by:{$0.0>$1.0}).prefix(10) { print("  \(k) 画素  \(n)") }

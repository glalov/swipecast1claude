// Generator Editor daily check. Usage: node draft-check.cjs <drafts.json>
// drafts.json: [{id,title,type,tagline,synopsis,pay,crew_credits,schedule_note,submission_requirements,
//   shoot_start,shoot_end,deadline,location,roles:[{id,name,description,gender,role_type,age_range,pay,rate_amount,rate_unit,est_days}]}]
// Prints the same problems the admin Publish check shows, per draft.
const {loadACG}=require("./load.cjs");
const {ctx}=loadACG();
const list=require(require("path").resolve(process.argv[2]));
let bad=0;
for(const d of list){
  let probs=[];
  try{probs=ctx.listingTextProblems(d,d.roles||[]).map(p=>p.msg);}catch(e){probs=["(check crashed: "+e.message+")"];}
  if(probs.length)bad++;
  console.log(`\n${d.id} | ${d.type} | ${d.title}\n  ${probs.length?probs.join("\n  "):"clean"}`);
}
console.log(`\n${list.length} drafts, ${bad} with problems`);

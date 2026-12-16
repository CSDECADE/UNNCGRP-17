#define main planner_cli_main
#include "../../tools/nuav/planner.c"
#undef main
#include <assert.h>

static void check_detail_pairs(void) {
    Sample cells[] = {{.p={0,10,0}}, {.p={0,12,0}}};
    View views[] = {{.p={0,0,0}}, {.p={0,0,.2}}, {.p={5,0,0}}, {.p={1,0,0}}, {.p={-10,0,0}}};
    CovWork w = {.v=views,.nv=5};
    float pixels[] = {1,1,.85f,1,1, 1,1,0,1,1}, priority[] = {1,.5f};
    TrackSupport tracks[2] = {0};
    InfillTargets t = {.samples=cells,.weights=pixels,.detailPriority=priority,.count=2,.tracks=tracks};
    /* A high track score cannot compensate for a narrow/wide target angle.
       The only suitable original sees the first target but not the second. */
    consider_detail_partner(&tracks[0],&t,&w,0,3,2,100,8,.9);
    consider_detail_partner(&tracks[0],&t,&w,0,4,2,100,8,.9);
    assert(tracks[0].partner.fixedRow==0);
    consider_detail_partner(&tracks[0],&t,&w,0,2,2,15,3,.3);
    assert(tracks[0].partner.fixedRow==1 && tracks[0].partner.cells==1);
    assert(tracks[0].partner.angleDeg>26 && tracks[0].partner.angleDeg<27);
    /* The other candidate sees the same geometry but lacks a reliable original. */
    prepare_detail_pairs(&t,&w,2);
    assert(w.v[0].partner.fixedRow==1 && pixels[0]>0 && pixels[5]==0);
    assert(!w.v[1].partner.fixedRow && pixels[1]==0 && pixels[6]==0);
    unsigned char used[] = {0,0};
    double gains[2] = {0};
    detail_gains(&t,w.nv,2,used,gains);
    assert(gains[0]>0 && gains[1]==0);
    used[0] = 1;
    pixels[1] = pixels[0]; /* A later qualified shot repeating that evidence adds nothing. */
    gains[0] = gains[1] = 0;
    detail_gains(&t,w.nv,2,used,gains);
    assert(gains[0]==0 && gains[1]==0);

    int fixed[4];
    Vec3 centers[] = {{-10,0,0},{5.02,0,0},{80,0,0},{5.03,0,0}};
    match_fixed_views(centers,3,&w,2,fixed);
    assert(fixed[0]==4 && fixed[1]==2 && fixed[2]==-1);
    match_fixed_views(centers,4,&w,2,fixed);
    assert(fixed[1]==-1 && fixed[3]==-1);
    views[3].p = views[2].p;
    match_fixed_views(centers,2,&w,2,fixed);
    assert(fixed[1]==-1);
}

int main(void) {
    check_detail_pairs();
    Scene scene = {0};
    scene.bvh.root = -1;
    scene.p.infillTracks = "fixture-tracks.txt";
    scene.p.coverFovDeg = scene.p.infillFov = 90;
    scene.p.infillWidth = scene.p.infillHeight = 1000;
    scene.p.coverMaxRange = 40;
    /* Views 0/1 coincide, but only view 0 sees a target. View 2 looks away. */
    View views[] = {{.aim={0,1,0}}, {.aim={0,1,0}}, {.aim={0,-1,0}}, {.aim={0,1,0}}};
    CovWork w = {.v=views,.nv=4};
    float weights[] = {1,0,1,1};
    InfillTargets t = {.weights=weights,.count=1};
    TrackSupport support[3] = {0};
    FILE *f = fopen(scene.p.infillTracks, "w");
    assert(f);
    fprintf(f,"3 16\n-1 0 0\n0 0 0\n1 0 0\n");
    for (int j=0; j<4; j++) for (int i=0; i<4; i++)
        fprintf(f,"%d 10 %d 3 0 1 2\n",4*i-6,4*j-6);
    assert(fclose(f)==0);
    assert(apply_track_support(&t,&scene,&w,3,support));
    assert(support[0].matches==16 && support[0].tiles==16);
    assert(target_quality(&t,w.nv,0,0)>0 && target_quality(&t,w.nv,0,0)<1);
    assert(target_quality(&t,w.nv,0,1)==0 && target_quality(&t,w.nv,0,2)==0);
    assert(target_quality(&t,w.nv,0,3)==1);
    Sample cell = {.p={0,10,0},.n={0,-1,0}};
    t.samples = &cell;
    float priority = .25f;
    t.detailPriority = &priority;
    views[2].p = v3(2,0,0);
    double anchors[] = {1,1,1,1};
    TargetChoices shortlist = {0};
    Observation scratch[4];
    shortlist_targets(&shortlist,&t,&w,3,anchors,scratch);
    assert(shortlist.n==1 && shortlist.views[0].view==0);
    int tiles;
    assert(track_support_score(300,1,&tiles)==0);
    assert(track_support_score(11,0xffff,&tiles)==0);
    InfillTargets measured = {0};
    assert(read_target_occupancy(&measured,"0 100"));
    measured.count++;
    assert(read_target_occupancy(&measured,"25 100"));
    measured.count++;
    assert(read_target_occupancy(&measured,"0 25"));
    assert(measured.detailPriority[0]==1 && measured.detailPriority[1]==.25f);
    assert(measured.detailPriority[2]==.25f);
    free(measured.detailPriority);
    return 0;
}

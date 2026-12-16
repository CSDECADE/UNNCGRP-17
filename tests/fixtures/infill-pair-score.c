/* Exercise the actual targeted route objective on one wall cell, without a mesh loader. */
#define main planner_cli_main
#include "../../tools/nuav/planner.c"
#undef main
#include <assert.h>

int main(void) {
    Sample wall = {.p = {0,0,0}, .n = {0,1,0}};
    View views[] = {{.p={-1,2,0}}, {.p={1,2,0}}, {.p={-1,2,0}}};
    CovWork w = {.v=views, .nv=3};
    float pixels[] = {.8f,.8f,0};
    InfillTargets t = {.samples=&wall, .weights=pixels, .count=1};
    int fixedId = 2;
    Sol route = {.a={&fixedId}, .k={1}};
    double anchors[] = {.5,.4,1}, gain[2] = {0};
    unsigned char used[3] = {0};
    Observation scratch[3];
    TargetChoices choices = {0};
    TargetAction pair[1];
    shortlist_targets(&choices,&t,&w,2,anchors,scratch);
    assert(choices.n == 2);
    /* The old photo sees adjacent geometry, but not this cell. No single helps;
       the two cameras make a useful, anchored pair only when two slots remain. */
    assert(target_actions(&t,&choices,&w,&route,anchors,used,gain,pair,0,scratch) == 0);
    assert(target_actions(&t,&choices,&w,&route,anchors,used,gain,pair,1,scratch) == 1);
    assert(gain[0] == 0 && gain[1] == 0 && pair[0].gain > 0);
    /* A tiny change in normalized utility is not worth an extra pair. */
    choices.views[0].quality = .001;
    assert(target_actions(&t,&choices,&w,&route,anchors,used,gain,pair,1,scratch) == 0);
    choices.views[0].quality = pixels[0];
    /* One old ray now supplies the left view. Only the right camera adds information. */
    pixels[2] = .8f;
    assert(target_actions(&t,&choices,&w,&route,anchors,used,gain,pair,1,scratch) == 0);
    assert(gain[0] == 0 && gain[1] > 0);
    /* Route can stop: comparing two identical directions or two detached views gives no reward. */
    assert(paired_quality(choices.views[0],choices.views[0]) == 0);
    choices.views[0].anchor = choices.views[1].anchor = 0;
    pixels[2] = 0;
    assert(target_actions(&t,&choices,&w,&route,anchors,used,gain,pair,1,scratch) == 0);
    return 0;
}

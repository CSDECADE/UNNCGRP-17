/* Check the optical score independently of route insertion costs. */
#define main planner_cli_main
#include "../../tools/nuav/planner.c"
#undef main
#include <assert.h>

int main(void) {
    View camera = {.p = {0,0,0}, .aim = {0,1,0}};
    Sample wall = {.p = {0,10,0}, .n = {0,-1,0}};
    Vec3 right = v3(1,0,0), up = v3(0,0,1);
    const double focal = 1000;
    double centered = target_pixel_gain(&wall, &camera, right, up, focal, 2000, 1500);
    /* A 1 m square at depth 10 spans 100 x 100 pixels before edge weighting. */
    assert(centered > 9500 && centered < 10000);
    wall.p.y = 20;
    double distant = target_pixel_gain(&wall, &camera, right, up, focal, 2000, 1500);
    assert(distant > 2400 && distant < 2500);
    wall.p = v3(0,10,6);
    double lowerMargin = target_pixel_gain(&wall, &camera, right, up, focal, 2000, 1500);
    assert(fabs(lowerMargin - 4000) < 1e-7);
    wall.p = v3(10,10,0);
    double cropped = target_pixel_gain(&wall, &camera, right, up, focal, 2000, 1500);
    assert(cropped > 0 && cropped < lowerMargin);
    assert(target_pixel_gain(&wall, &camera, right, up, focal, 1500, 1500) == 0);
    wall.p = v3(0,-10,0);
    assert(target_pixel_gain(&wall, &camera, right, up, focal, 2000, 1500) == 0);
    return 0;
}

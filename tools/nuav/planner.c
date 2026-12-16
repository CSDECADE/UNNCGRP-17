
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include <float.h>
#include <ctype.h>
#include <limits.h>
#include <time.h>
#include <stddef.h>
#include <stdint.h>
#include <errno.h>

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

#define INF_DBL 1e300

/* 候选池容量与组合搜索重启上限（default_params / CLI / 求解器共用） */
#define COVN_TOP_ORDER 12  /* 候选池容量：跨 seed 保留 est 最优的若干解 */
#define COV_MAX_RESTARTS 8  /* --restarts 上限 */

/* 1. 参数（全部可在命令行覆盖） */
typedef struct {
    double clearance;      /* 离建筑最小距离（m）——核心安全参数 */
    double maxSpeed;       /* 水平最大巡航速度（m/s） */
    double climbSpeed;     /* 垂直最大速度（m/s） */
    double climbTimeWeight;   /* 上行规划时间权重 */
    double descentTimeWeight; /* 下行规划时间权重 */
    double maxClimbAngle;  /* 最大爬升/俯冲角（deg） */
    double minTurnRadius;  /* 最小转弯半径（m），0 = 不限制 */
    double res;            /* 栅格分辨率（m） */
    double droneRadius;    /* 无人机包络半径（m） */
    double boundsPadding;  /* 包围盒外扩（m） */
    double maxCeil;        /* 飞行高度上限（m），0=不限 */
    int    anytimeRounds;  /* Anytime A* 轮数 */
    double weights[8];     /* 每轮启发式权重 */
    long   maxExpansions;  /* 扩展节点上限 */
    char   output[512];    /* 输出文件 */
    int    verbose;        /* 过程日志 */
    int    jerkLimit;      /* 姿态平滑（限制折角） */
    double maxTurnDeg;     /* 单顶点最大折角（deg） */
    /* --- 覆盖规划参数 --- */
    int    coverageEnabled;   /* 1=全覆盖+时间最短，0=原起终点时间最短 */
    double effectiveCoverageRatio; /* 有效采样点覆盖率要求 (0,1]，默认 1.0 */
    const char *infillTargets;  /* Optional ENU surface samples for reconstruction infill. */
    const char *infillTracks;   /* Stable sparse tracks in the same ENU frame as the proxy. */
    int infillMaxShots;         /* Zero keeps the time-only budget. */
    int infillWidth, infillHeight; /* Targeted infill uses the capture raster. */
    double infillFov;          /* Guaranteed FOV for insertions into a fixed, mixed-camera fleet. */
    double infillSeconds;      /* Additional fleet flight + exposure seconds for multi-view capture. */
    double coverFovDeg;       /* 相机圆锥全角（deg） */
    double coverPitchLimitDeg; /* 相机光轴相对水平面的最大俯仰角（deg） */
    double coverMaxRange;     /* 最大拍照距离（m） */
    double coverSampleStep;   /* 外表面采样间距（m），<=0 时取 res */
    double coverShotBase;     /* 单张基础拍照时间（s） */
    double coverShotRate;     /* 每米距离附加拍照时间（s/m） */
    double coverShotDistMin;  /* 最近拍照距离（m），<=0 时自动 */
    double coverShotDistMax;  /* 最远拍照距离（m） */
    int    coverDistLevels;   /* 距离档位数 1..6 */
    double coverIncidenceDeg; /* 最大视线-法线夹角（deg） */
    unsigned coverSeed;       /* 启发式随机种子 */
    int    coverRestarts;     /* 组合搜索多 seed 重启轮数，0 = 自动 */
    int    coverRefineTop;    /* 精确 A* 复核的候选数，0 = 自动 */
} Params;

static Params default_params(void) {
    Params p;
    p.clearance      = 5.0;
    p.maxSpeed       = 12.0;
    p.climbSpeed     = 4.0;
    p.climbTimeWeight   = 1.2;
    p.descentTimeWeight = 0.8;
    p.maxClimbAngle  = 30.0;
    p.minTurnRadius  = 8.0;
    p.res            = 2.0;
    p.droneRadius    = 0.5;
    p.boundsPadding  = 30.0;
    p.maxCeil        = 0.0;
    p.anytimeRounds  = 4;
    p.weights[0] = 2.0; p.weights[1] = 1.5; p.weights[2] = 1.25; p.weights[3] = 1.0;
    p.weights[4] = 1.0; p.weights[5] = 1.0; p.weights[6] = 1.0; p.weights[7] = 1.0;
    p.maxExpansions  = 3000000L;
    strcpy(p.output, "drone_path.json");
    p.verbose        = 1;
    p.jerkLimit      = 1;
    p.maxTurnDeg     = 60.0;
    p.coverageEnabled   = 1;
    p.effectiveCoverageRatio = 1.0;
    p.infillTargets = NULL; p.infillTracks = NULL;
    p.infillMaxShots = 0;
    p.infillWidth = 2048; p.infillHeight = 1536;
    p.infillFov = 120;
    p.infillSeconds = 0;
    p.coverFovDeg       = 70.0;
    p.coverPitchLimitDeg = 30.0;
    p.coverMaxRange     = 80.0;
    p.coverSampleStep   = 0.0;      /* 0 = 跟随 res */
    p.coverShotBase     = 1.5;
    p.coverShotRate     = 0.12;
    p.coverShotDistMin  = 0.0;      /* 0 = clearance + droneRadius + res */
    p.coverShotDistMax  = 30.0;
    p.coverDistLevels   = 4;
    p.coverIncidenceDeg = 70.0;
    p.coverSeed         = 20240611u;
    p.coverRestarts     = 0;        /* 0 = 自动（实测 2 轮已能稳定取到最优） */
    p.coverRefineTop    = 0;        /* 0 = 自动：小场景全池、大场景收敛预算 */
    return p;
}




typedef struct { double x, y, z; } Vec3;

static Vec3 v3(double x, double y, double z) { Vec3 v = {x, y, z}; return v; }
static Vec3 v_add(Vec3 a, Vec3 b) { return v3(a.x + b.x, a.y + b.y, a.z + b.z); }
static Vec3 v_sub(Vec3 a, Vec3 b) { return v3(a.x - b.x, a.y - b.y, a.z - b.z); }
static Vec3 v_mul(Vec3 a, double k) { return v3(a.x * k, a.y * k, a.z * k); }
static double v_dot(Vec3 a, Vec3 b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
static Vec3 v_cross(Vec3 a, Vec3 b) {
    return v3(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x);
}
static double v_norm(Vec3 a) { return sqrt(a.x * a.x + a.y * a.y + a.z * a.z); }
static double v_norm2(Vec3 a) { return a.x * a.x + a.y * a.y + a.z * a.z; }
static double v_dist(Vec3 a, Vec3 b) { return v_norm(v_sub(a, b)); }
static Vec3 v_normalize(Vec3 a) {
    double n = v_norm(a);
    return n < 1e-12 ? v3(0, 0, 0) : v_mul(a, 1.0 / n);
}
static double clamp_d(double x, double lo, double hi) { return x < lo ? lo : (x > hi ? hi : x); }


typedef struct {
    Vec3 *verts;   int nverts;
    int  *faces;   int nfaces;   
    int *faceBuilding;
    char **buildingNames;
    int nBuildings, buildingCap;
} Mesh;








typedef struct Bvh {
    Vec3 *verts;
    int  *faces;        
    int  *faceIdx;      
    double *lb, *ub;    
    
    double *bmin, *bmax; 
    int *left, *right;   
    int *lo, *hi;        
    int nodeCount, cap;
    int root;
} Bvh;


static double bvh_centroid(Bvh *b, int i, int axis) {
    int fb = b->faceIdx[i] * 3;
    return (b->lb[fb + axis] + b->ub[fb + axis]) * 0.5;
}
static void bvh_partition(Bvh *b, int from, int to, int k, int axis) {
    int *idx = b->faceIdx;
    int lo = from, hi = to - 1;
    while (lo < hi) {
        int i = lo, j = hi;
        double pivot = bvh_centroid(b, (lo + hi) / 2, axis);
        while (i <= j) {
            while (i <= j && bvh_centroid(b, i, axis) < pivot) i++;
            while (i <= j && bvh_centroid(b, j, axis) > pivot) j--;
            if (i <= j) { int t = idx[i]; idx[i] = idx[j]; idx[j] = t; i++; j--; }
        }
        if (k <= j) hi = j; else lo = i;
    }
}

static void bvh_build_node(Bvh *b, int node, int from, int to) {
    int base = node * 3;
    b->bmin[base]     = b->bmax[base]     = b->lb[b->faceIdx[from] * 3];
    b->bmin[base + 1] = b->bmax[base + 1] = b->lb[b->faceIdx[from] * 3 + 1];
    b->bmin[base + 2] = b->bmax[base + 2] = b->lb[b->faceIdx[from] * 3 + 2];
    for (int i = from; i < to; i++) {
        int f = b->faceIdx[i], fb = f * 3;
        for (int k = 0; k < 3; k++) {
            b->bmin[base + k] = fmin(b->bmin[base + k], b->lb[fb + k]);
            b->bmax[base + k] = fmax(b->bmax[base + k], b->ub[fb + k]);
        }
    }
    b->left[node] = b->right[node] = -1;
    b->lo[node] = b->hi[node] = -1;
    if (to - from <= 2) {           
        b->lo[node] = from; b->hi[node] = to;
        return;
    }
    
    int axis = 0;
    for (int k = 1; k < 3; k++)
        if (b->bmax[base + k] - b->bmin[base + k] > b->bmax[base + axis] - b->bmin[base + axis])
            axis = k;
    int mid = (from + to) / 2;
    bvh_partition(b, from, to, mid, axis);
    b->left[node]  = ++b->nodeCount; bvh_build_node(b, b->left[node], from, mid);
    b->right[node] = ++b->nodeCount; bvh_build_node(b, b->right[node], mid, to);
}

static double point_triangle_dist2(Vec3 p, Vec3 a, Vec3 b, Vec3 c) {
    
    Vec3 ab = v_sub(b, a), ac = v_sub(c, a), ap = v_sub(p, a);
    double d1 = v_dot(ab, ap), d2 = v_dot(ac, ap);
    if (d1 <= 0 && d2 <= 0) return v_norm2(ap);
    Vec3 bp = v_sub(p, b);
    double d3 = v_dot(ab, bp), d4 = v_dot(ac, bp);
    if (d3 >= 0 && d4 <= d3) return v_norm2(bp);
    double vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) {
        double vv = d1 / (d1 - d3);
        return v_norm2(v_sub(p, v_add(a, v_mul(ab, vv))));
    }
    Vec3 cp = v_sub(p, c);
    double d5 = v_dot(ab, cp), d6 = v_dot(ac, cp);
    if (d6 >= 0 && d5 <= d6) return v_norm2(cp);
    double vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) {
        double w = d2 / (d2 - d6);
        return v_norm2(v_sub(p, v_add(a, v_mul(ac, w))));
    }
    double va = d3 * d6 - d5 * d4;
    if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
        double w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
        return v_norm2(v_sub(p, v_add(b, v_mul(v_sub(c, b), w))));
    }
    double denom = 1.0 / (va + vb + vc);
    double vv = vb * denom, w = vc * denom;
    return v_norm2(v_sub(p, v_add(a, v_add(v_mul(ab, vv), v_mul(ac, w)))));
}

static double box_dist2_node(Bvh *b, int node, Vec3 p) {
    int base = node * 3;
    double dx = fmax(0, fmax(b->bmin[base] - p.x, p.x - b->bmax[base]));
    double dy = fmax(0, fmax(b->bmin[base + 1] - p.y, p.y - b->bmax[base + 1]));
    double dz = fmax(0, fmax(b->bmin[base + 2] - p.z, p.z - b->bmax[base + 2]));
    return dx * dx + dy * dy + dz * dz;
}

static double bvh_closest_rec(Bvh *b, int node, Vec3 p, double best) {
    if (box_dist2_node(b, node, p) >= best) return best;
    if (b->lo[node] >= 0) {   
        for (int i = b->lo[node]; i < b->hi[node]; i++) {
            int f = b->faceIdx[i] * 3;
            Vec3 a = b->verts[b->faces[f]];
            Vec3 bb = b->verts[b->faces[f + 1]];
            Vec3 c = b->verts[b->faces[f + 2]];
            double d2 = point_triangle_dist2(p, a, bb, c);
            if (d2 < best) best = d2;
        }
        return best;
    }
    double dl = b->left[node]  >= 0 ? box_dist2_node(b, b->left[node], p)  : INF_DBL;
    double dr = b->right[node] >= 0 ? box_dist2_node(b, b->right[node], p) : INF_DBL;
    if (dl <= dr) {
        if (b->left[node]  >= 0) best = bvh_closest_rec(b, b->left[node], p, best);
        if (b->right[node] >= 0) best = bvh_closest_rec(b, b->right[node], p, best);
    } else {
        if (b->right[node] >= 0) best = bvh_closest_rec(b, b->right[node], p, best);
        if (b->left[node]  >= 0) best = bvh_closest_rec(b, b->left[node], p, best);
    }
    return best;
}

static double bvh_closest2(Bvh *b, Vec3 p) {
    if (b->root < 0) return INF_DBL;
    return bvh_closest_rec(b, b->root, p, INF_DBL);
}


#define MESH_SURFACE_EPS 1e-10 /* m */

/* -1 表示射线经过边、顶点或与面近乎共面，需要换方向重试。 */
static int ray_hits_tri(Vec3 o, Vec3 d, Vec3 a, Vec3 b, Vec3 c) {
    const double baryEps = 1e-10;
    Vec3 e1 = v_sub(b, a), e2 = v_sub(c, a);
    Vec3 normal = v_cross(e1, e2);
    double normalSize = fabs(normal.x) + fabs(normal.y) + fabs(normal.z);
    if (normalSize == 0.0) return 0;
    Vec3 h = v_cross(d, e2);
    double det = v_dot(e1, h);
    Vec3 s = v_sub(o, a);
    if (fabs(det) <= 64.0 * DBL_EPSILON * normalSize) {
        if (det == 0.0 && fabs(v_dot(normal, s)) > MESH_SURFACE_EPS * normalSize) return 0;
        return -1;
    }
    double inv = 1.0 / det;
    double u = inv * v_dot(s, h);
    if (u < -baryEps || u > 1.0 + baryEps) return 0;
    Vec3 q = v_cross(s, e1);
    double vv = inv * v_dot(d, q);
    double w = 1.0 - u - vv;
    if (vv < -baryEps || w < -baryEps) return 0;
    double t = inv * v_dot(e2, q);
    if (t < -MESH_SURFACE_EPS) return 0;
    if (t <= MESH_SURFACE_EPS || u <= baryEps || vv <= baryEps || w <= baryEps) return -1;
    return 1;
}



static int ray_box_hit(Bvh *b, int node, Vec3 o, Vec3 d) {
    int base = node * 3;
    double tmin = 0.0, tmax = INF_DBL;
    for (int k = 0; k < 3; k++) {
        double origin = (k == 0) ? o.x : (k == 1) ? o.y : o.z;
        double dir    = (k == 0) ? d.x : (k == 1) ? d.y : d.z;
        double mn = b->bmin[base + k], mx = b->bmax[base + k];
        if (fabs(dir) < 1e-12) {
            if (origin < mn || origin > mx) return 0;
        } else {
            double t1 = (mn - origin) / dir, t2 = (mx - origin) / dir;
            if (t1 > t2) { double t = t1; t1 = t2; t2 = t; }
            if (t1 > tmin) tmin = t1;
            if (t2 < tmax) tmax = t2;
            if (tmin > tmax) return 0;
        }
    }
    return 1;
}


static int ray_hits_count(Bvh *b, int node, Vec3 o, Vec3 d) {
    if (!ray_box_hit(b, node, o, d)) return 0;
    int cnt = 0;
    if (b->lo[node] >= 0) {
        for (int i = b->lo[node]; i < b->hi[node]; i++) {
            int f = b->faceIdx[i] * 3;
            int hit = ray_hits_tri(o, d, b->verts[b->faces[f]],
                                   b->verts[b->faces[f + 1]], b->verts[b->faces[f + 2]]);
            if (hit < 0) return -1;
            cnt += hit;
        }
        return cnt;
    }
    int left = ray_hits_count(b, b->left[node], o, d);
    if (left < 0) return -1;
    int right = ray_hits_count(b, b->right[node], o, d);
    return right < 0 ? -1 : left + right;
}

static int mesh_is_inside(Bvh *b, Vec3 p) {
    static const Vec3 directions[] = {
        {1.0, 0.3713906763541037, 0.529113}, {-0.64317, 1.0, 0.23791},
        {0.29383, -0.72861, 1.0}, {-1.0, -0.46711, -0.81319}
    };
    if (b->root < 0 || box_dist2_node(b, b->root, p) > 0.0) return 0;
    for (size_t i = 0; i < sizeof(directions) / sizeof(directions[0]); i++) {
        int hits = ray_hits_count(b, b->root, p, v_normalize(directions[i]));
        if (hits >= 0) return hits & 1;
    }
    return 1; /* 表面或所有方向都不确定，保守地视为占用。 */
}

static void bvh_free(Bvh *b) {
    free(b->faceIdx); free(b->lb); free(b->ub);
    free(b->bmin); free(b->bmax); free(b->left); free(b->right);
    free(b->lo); free(b->hi);
    b->faceIdx = NULL; b->lb = NULL; b->ub = NULL;
    b->bmin = NULL; b->bmax = NULL; b->left = NULL; b->right = NULL;
    b->lo = NULL; b->hi = NULL;
    b->nodeCount = 0; b->cap = 0; b->root = -1;
}


static int bvh_build(Bvh *b, Mesh *m) {
    memset(b, 0, sizeof(*b));
    b->root = -1;
    b->verts = m->verts; b->faces = m->faces;
    int n = m->nfaces / 3;   
    if (n > (INT_MAX - 1) / 2) return 0;
    b->faceIdx = (int *)malloc(sizeof(int) * (n > 0 ? n : 1));
    b->lb = (double *)malloc(sizeof(double) * 3 * (n > 0 ? n : 1));
    b->ub = (double *)malloc(sizeof(double) * 3 * (n > 0 ? n : 1));
    if (!b->faceIdx || !b->lb || !b->ub) { bvh_free(b); return 0; }
    for (int i = 0; i < n; i++) {
        b->faceIdx[i] = i;
        int fb = i * 3;
        Vec3 vs[3] = { m->verts[m->faces[fb]], m->verts[m->faces[fb + 1]], m->verts[m->faces[fb + 2]] };
        double coords[3][3] = {
            { vs[0].x, vs[0].y, vs[0].z },
            { vs[1].x, vs[1].y, vs[1].z },
            { vs[2].x, vs[2].y, vs[2].z }
        };
        for (int k = 0; k < 3; k++) {
            b->lb[fb + k] = fmin(fmin(coords[0][k], coords[1][k]), coords[2][k]);
            b->ub[fb + k] = fmax(fmax(coords[0][k], coords[1][k]), coords[2][k]);
        }
    }
    int cap = n > 0 ? 2 * n : 2;
    b->bmin = (double *)malloc(sizeof(double) * 3 * cap);
    b->bmax = (double *)malloc(sizeof(double) * 3 * cap);
    b->left = (int *)malloc(sizeof(int) * cap);
    b->right = (int *)malloc(sizeof(int) * cap);
    b->lo = (int *)malloc(sizeof(int) * cap);
    b->hi = (int *)malloc(sizeof(int) * cap);
    if (!b->bmin || !b->bmax || !b->left || !b->right || !b->lo || !b->hi) {
        bvh_free(b);
        return 0;
    }
    b->cap = cap;
    b->nodeCount = 0;
    b->root = n == 0 ? -1 : 0;
    if (n > 0) bvh_build_node(b, 0, 0, n);
    return 1;
}




typedef struct {
    Mesh mesh;
    Bvh  bvh;
    Params p;
    double bounds[6];        
    int nx, ny, nz;
    long totalCells;
    unsigned char *freeCache;
    double minV, maxV, maxCeil;
} Scene;

static void scene_free(Scene *sc) {
    bvh_free(&sc->bvh);
    free(sc->mesh.verts);
    free(sc->mesh.faces);
    free(sc->mesh.faceBuilding);
    for (int i = 0; i < sc->mesh.nBuildings; i++) free(sc->mesh.buildingNames[i]);
    free(sc->mesh.buildingNames);
    free(sc->freeCache);
}

static void scene_bounds(Scene *sc) {
    double *bb = sc->bounds;
    bb[0] = bb[1] = bb[2] = INF_DBL;
    bb[3] = bb[4] = bb[5] = -INF_DBL;
    for (int i = 0; i < sc->mesh.nverts; i++) {
        Vec3 v = sc->mesh.verts[i];
        bb[0] = fmin(bb[0], v.x); bb[1] = fmin(bb[1], v.y); bb[2] = fmin(bb[2], v.z);
        bb[3] = fmax(bb[3], v.x); bb[4] = fmax(bb[4], v.y); bb[5] = fmax(bb[5], v.z);
    }
    if (sc->mesh.nverts == 0) { bb[0]=bb[1]=bb[2]=-10; bb[3]=bb[4]=bb[5]=10; }
    double pad = sc->p.boundsPadding + sc->p.clearance + 5 * sc->p.res;
    bb[0] -= pad; bb[1] -= pad; bb[5] += pad; bb[3] += pad; bb[4] += pad;
    bb[2] = fmin(bb[2] - pad, -5.0);
}

static int scene_finalize(Scene *sc, Params p) {
    sc->p = p;
    if (!bvh_build(&sc->bvh, &sc->mesh)) {
        fprintf(stderr, "BVH 构建失败或模型面数超出支持范围\n");
        return 0;
    }
    scene_bounds(sc);
    double *bb = sc->bounds;
    double dx = ceil((bb[3] - bb[0]) / p.res) + 1;
    double dy = ceil((bb[4] - bb[1]) / p.res) + 1;
    double dz = ceil((bb[5] - bb[2]) / p.res) + 1;
    if (!isfinite(dx) || !isfinite(dy) || !isfinite(dz) ||
        dx > INT_MAX || dy > INT_MAX || dz > INT_MAX) {
        fprintf(stderr, "规划域尺寸溢出，请增大 res 或减小模型/包围范围\n");
        return 0;
    }
    sc->nx = (int)dx;
    sc->ny = (int)dy;
    sc->nz = (int)dz;
    int64_t xy = (int64_t)sc->nx * sc->ny;
    if (xy > 400000000LL || xy > 400000000LL / sc->nz) {
        fprintf(stderr, "栅格过大，请增大 res 或减小 padding\n");
        return 0;
    }
    int64_t cells = xy * sc->nz;
    sc->totalCells = cells > LONG_MAX ? LONG_MAX : (long)cells;
    if (sc->totalCells > 400000000L) {
        fprintf(stderr, "栅格过大（%ld 格），请增大 res 或减小 padding\n", sc->totalCells);
        return 0;
    }
    sc->minV = fmax(0, p.clearance - p.droneRadius);
    sc->maxV = p.clearance + 2 * p.res;
    sc->maxCeil = p.maxCeil;
    sc->freeCache = (unsigned char *)calloc((size_t)sc->totalCells, 1);
    if (!sc->freeCache) {
        fprintf(stderr, "无法分配栅格可行性缓存\n");
        return 0;
    }
    return 1;
}

static int sc_in_grid(Scene *sc, int x, int y, int z) {
    return x >= 0 && x < sc->nx && y >= 0 && y < sc->ny && z >= 0 && z < sc->nz;
}
static int sc_idx(Scene *sc, int x, int y, int z) { return (x * sc->ny + y) * sc->nz + z; }
static Vec3 sc_cell_center(Scene *sc, int x, int y, int z) {
    return v3(sc->bounds[0] + (x + 0.5) * sc->p.res,
              sc->bounds[1] + (y + 0.5) * sc->p.res,
              sc->bounds[2] + (z + 0.5) * sc->p.res);
}
static void sc_world_to_cell(Scene *sc, Vec3 w, int *out) {
    out[0] = (int)floor((w.x - sc->bounds[0]) / sc->p.res);
    out[1] = (int)floor((w.y - sc->bounds[1]) / sc->p.res);
    out[2] = (int)floor((w.z - sc->bounds[2]) / sc->p.res);
}


static double sc_sd(Scene *sc, Vec3 w) {
    double g = w.z;   
    double d2 = bvh_closest2(&sc->bvh, w);
    if (d2 >= INF_DBL * 0.5) return INF_DBL;
    if (d2 <= MESH_SURFACE_EPS * MESH_SURFACE_EPS) return -MESH_SURFACE_EPS;
    double d = sqrt(d2);
    if (mesh_is_inside(&sc->bvh, w)) d = -d;
    return d < g ? d : g;   
}

static int sc_point_free(Scene *sc, Vec3 c) {
    if (c.x < sc->bounds[0] || c.x > sc->bounds[3] ||
        c.y < sc->bounds[1] || c.y > sc->bounds[4] ||
        c.z < sc->bounds[2] || c.z > sc->bounds[5]) return 0;
    double d = sc_sd(sc, c);
    if (d < sc->minV) return 0;
    if (c.z < sc->minV) return 0;
    if (c.z > sc->bounds[5] - 2 * sc->p.res) return 0;
    return sc->p.maxCeil <= 0 || c.z <= sc->p.maxCeil;
}


static int sc_free(Scene *sc, int x, int y, int z) {
    int idx = sc_idx(sc, x, y, z);
    if (sc->freeCache[idx]) return sc->freeCache[idx] == 1;
    int isFree = sc_point_free(sc, sc_cell_center(sc, x, y, z));
    sc->freeCache[idx] = isFree ? 1 : 2;
    return isFree;
}


static int sc_segment_free(Scene *sc, Vec3 a, Vec3 b, double cap) {
    double len = v_dist(a, b);
    double spacing = fmin(sc->p.res * 0.5, 0.5);
    double sampleCount = ceil(len / spacing);
    if (!isfinite(len) || !isfinite(sampleCount) || sampleCount > INT_MAX) return 0;
    int steps = (int)sampleCount;
    if (steps < 1) steps = 1;
    if (steps < 1) steps = 1;
    double margin = len / steps * 0.5;
    for (int i = 0; i <= steps; i++) {
        Vec3 q = v_add(a, v_mul(v_sub(b, a), (double)i / steps));
        if (sc_sd(sc, q) < cap + margin) return 0;
        if (q.z < cap + margin) return 0;
        if (sc->p.maxCeil > 0 && q.z > sc->p.maxCeil - margin) return 0;
    }
    return 1;
}


static double sc_travel_time(Scene *sc, Vec3 a, Vec3 b) {
    Vec3 d = v_sub(b, a);
    double horiz = hypot(d.x, d.y);
    double vert = fabs(d.z);
    if (horiz < 1e-12 && vert < 1e-12) return 0;
    double angle = atan2(vert, horiz) * 180.0 / M_PI;
    if (angle > sc->p.maxClimbAngle + 1e-9) return INF_DBL;
    double tH = horiz / fmax(1e-6, sc->p.maxSpeed);
    double tV = vert / fmax(1e-6, sc->p.climbSpeed);
    return fmax(tH, tV);
}

static double sc_travel_cost(Scene *sc, Vec3 a, Vec3 b) {
    Vec3 d = v_sub(b, a);
    double horiz = hypot(d.x, d.y);
    double vert = fabs(d.z);
    if (horiz < 1e-12 && vert < 1e-12) return 0;
    double physicalTime = sc_travel_time(sc, a, b);
    if (!isfinite(physicalTime) || physicalTime >= INF_DBL) return physicalTime;
    double weight = d.z > 0 ? sc->p.climbTimeWeight : sc->p.descentTimeWeight;
    double tH = horiz / fmax(1e-6, sc->p.maxSpeed);
    double tV = vert / fmax(1e-6, sc->p.climbSpeed);
    return fmax(tH, tV * weight);
}



static void mesh_init(Mesh *m) {
    memset(m, 0, sizeof(*m));
}

static int mesh_reserve_verts(Mesh *m, int cap) {
    Vec3 *verts = (Vec3 *)realloc(m->verts, sizeof(Vec3) * (size_t)cap);
    if (!verts) return 0;
    m->verts = verts;
    return 1;
}
static int mesh_reserve_faces(Mesh *m, int cap) {
    int *faces = (int *)realloc(m->faces, sizeof(int) * (size_t)cap);
    if (!faces) return 0;
    m->faces = faces;
    int *faceBuilding = (int *)realloc(m->faceBuilding, sizeof(int) * (size_t)cap);
    if (!faceBuilding) return 0;
    m->faceBuilding = faceBuilding;
    return 1;
}

static int mesh_building_id(Mesh *m, const char *name) {
    for (int i = 0; i < m->nBuildings; i++)
        if (!strcmp(m->buildingNames[i], name)) return i;
    if (m->nBuildings == m->buildingCap) {
        if (m->buildingCap > INT_MAX / 2) return -1;
        int nextCap = m->buildingCap ? m->buildingCap * 2 : 8;
        if ((size_t)nextCap > SIZE_MAX / sizeof(char *))
            return -1;
        char **next = (char **)realloc(m->buildingNames, sizeof(char *) * (size_t)nextCap);
        if (!next) return -1;
        m->buildingNames = next;
        m->buildingCap = nextCap;
    }
    size_t len = strlen(name);
    char *copy = (char *)malloc(len + 1);
    if (!copy) return -1;
    memcpy(copy, name, len + 1);
    m->buildingNames[m->nBuildings] = copy;
    return m->nBuildings++;
}

static int load_obj(const char *path, Mesh *m) {
    FILE *f = fopen(path, "r");
    if (!f) { fprintf(stderr, "无法打开 OBJ: %s\n", path); return -1; }
    char line[4096];
    int vcap = 0, fcap = 0;
    int lineNo = 0;
    int hasObjects = 0;
    while (fgets(line, sizeof(line), f)) {
        char *q = line;
        while (*q && isspace((unsigned char)*q)) q++;
        if (q[0] == 'o' && isspace((unsigned char)q[1])) {
            hasObjects = 1;
            break;
        }
    }
    if (ferror(f)) {
        fprintf(stderr, "读取 OBJ 时发生 I/O 错误: %s\n", path);
        fclose(f);
        return -1;
    }
    rewind(f);
    char currentBuilding[sizeof(line)] = "(default)";
    while (fgets(line, sizeof(line), f)) {
        lineNo++;
        if (!strchr(line, '\n') && !feof(f)) {
            fprintf(stderr, "OBJ 第 %d 行过长\n", lineNo);
            fclose(f);
            return -1;
        }
        char *directive = line;
        while (*directive && isspace((unsigned char)*directive)) directive++;
        if ((directive[0] == 'o' || directive[0] == 'g') &&
            isspace((unsigned char)directive[1]) &&
            ((hasObjects && directive[0] == 'o') || (!hasObjects && directive[0] == 'g'))) {
            char *name = directive + 1;
            while (*name && isspace((unsigned char)*name)) name++;
            size_t len = strlen(name);
            while (len > 0 && isspace((unsigned char)name[len - 1])) len--;
            if (len == 0) {
                snprintf(currentBuilding, sizeof(currentBuilding), "(unnamed-%d)", lineNo);
            } else if (len < sizeof(currentBuilding)) {
                memcpy(currentBuilding, name, len);
                currentBuilding[len] = '\0';
            } else {
                fprintf(stderr, "OBJ 第 %d 行的建筑名称过长\n", lineNo);
                fclose(f);
                return -1;
            }
        }
        if (line[0] == 'v' && (isspace((unsigned char)line[1]) || line[1] == ' ')) {
            double x, y, z;
            if (sscanf(line + 1, "%lf %lf %lf", &x, &y, &z) != 3 ||
                !isfinite(x) || !isfinite(y) || !isfinite(z)) {
                fprintf(stderr, "OBJ 第 %d 行包含无效顶点\n", lineNo);
                fclose(f);
                return -1;
            }
            if (m->nverts >= vcap) {
                if (vcap > INT_MAX / 2) { fclose(f); return -1; }
                int nextCap = vcap ? vcap * 2 : 1024;
                if (!mesh_reserve_verts(m, nextCap)) { fclose(f); return -1; }
                vcap = nextCap;
            }
            m->verts[m->nverts++] = v3(x, y, z);
        } else if (line[0] == 'f' && (isspace((unsigned char)line[1]) || line[1] == ' ')) {
            int *idxs = NULL, nv = 0, idxCap = 0, invalid = 0;
            char *p = line + 1;
            while (*p) {
                while (*p && (isspace((unsigned char)*p))) p++;
                if (!*p || *p == '#') break;
                char *end;
                errno = 0;
                long raw = strtol(p, &end, 10);
                if (end == p || errno == ERANGE || raw == 0) {
                    invalid = 1;
                    break;
                }
                long resolved = raw > 0 ? raw - 1 : (long)m->nverts + raw;
                if (resolved < 0 || resolved >= m->nverts || resolved > INT_MAX) {
                    invalid = 1;
                    break;
                }
                if (nv == idxCap) {
                    if (idxCap > INT_MAX / 2) { invalid = 1; break; }
                    int nextCap = idxCap ? idxCap * 2 : 16;
                    int *next = (int *)realloc(idxs, sizeof(int) * (size_t)nextCap);
                    if (!next) { free(idxs); fclose(f); return -1; }
                    idxs = next;
                    idxCap = nextCap;
                }
                idxs[nv++] = (int)resolved;
                while (*end && !isspace((unsigned char)*end)) end++;
                p = end;
            }
            if (invalid) {
                fprintf(stderr, "OBJ 第 %d 行包含无效的面索引\n", lineNo);
                free(idxs);
                fclose(f);
                return -1;
            }
            int building = mesh_building_id(m, currentBuilding);
            if (building < 0) {
                free(idxs);
                fclose(f);
                return -1;
            }
            for (int i = 1; i + 1 < nv; i++) {
                if (m->nfaces > INT_MAX - 3) { free(idxs); fclose(f); return -1; }
                if (m->nfaces + 3 > fcap) {
                    if (fcap > INT_MAX / 2) { free(idxs); fclose(f); return -1; }
                    int nextCap = fcap ? fcap * 2 : 1024;
                    while (nextCap < m->nfaces + 3) {
                        if (nextCap > INT_MAX / 2) { free(idxs); fclose(f); return -1; }
                        nextCap *= 2;
                    }
                    if (!mesh_reserve_faces(m, nextCap)) { free(idxs); fclose(f); return -1; }
                    fcap = nextCap;
                }
                m->faces[m->nfaces++] = idxs[0];
                m->faces[m->nfaces++] = idxs[i];
                m->faces[m->nfaces++] = idxs[i + 1];
                m->faceBuilding[(m->nfaces / 3) - 1] = building;
            }
            free(idxs);
        }
    }
    if (ferror(f)) {
        fprintf(stderr, "读取 OBJ 时发生 I/O 错误: %s\n", path);
        fclose(f);
        return -1;
    }
    fclose(f);
    printf("OBJ 载入: %d 顶点, %d 三角面\n", m->nverts, m->nfaces / 3);
    return 0;
}




typedef struct {
    int x, y, z;
    int parent;      
    int id;
    double g, f;
} Node;

typedef struct {
    Node *a; int n, cap;
} MinHeap;

static int heap_init(MinHeap *h, int cap) {
    h->cap = cap > 16 ? cap : 16;
    h->a = (Node *)malloc(sizeof(Node) * h->cap);
    h->n = 0;
    return h->a != NULL;
}
static int heap_push(MinHeap *h, Node v) {
    if (h->n == h->cap) {
        if (h->cap > INT_MAX / 2) return 0;
        int nextCap = h->cap * 2;
        Node *next = (Node *)realloc(h->a, sizeof(Node) * (size_t)nextCap);
        if (!next) return 0;
        h->a = next;
        h->cap = nextCap;
    }
    h->a[h->n] = v; int i = h->n++;
    while (i > 0) { int pa = (i - 1) >> 1; if (h->a[pa].f <= h->a[i].f) break;
        Node t = h->a[pa]; h->a[pa] = h->a[i]; h->a[i] = t; i = pa; }
    return 1;
}
static Node heap_pop(MinHeap *h) {
    Node r = h->a[0]; h->a[0] = h->a[--h->n];
    int i = 0;
    for (;;) {
        int l = 2 * i + 1, rr = l + 1, mn = i;
        if (l < h->n && h->a[l].f < h->a[mn].f) mn = l;
        if (rr < h->n && h->a[rr].f < h->a[mn].f) mn = rr;
        if (mn == i) break;
        Node t = h->a[mn]; h->a[mn] = h->a[i]; h->a[i] = t; i = mn;
    }
    return r;
}
static int heap_empty(MinHeap *h) { return h->n == 0; }
static void heap_free(MinHeap *h) { free(h->a); }


typedef struct {
    uint64_t *keys;
    int *vals;
    size_t cap, mask, n;
} IntMap;

static size_t map_hash(uint64_t k, size_t mask) {
    k ^= k >> 30;
    k *= UINT64_C(0xbf58476d1ce4e5b9);
    k ^= k >> 27;
    k *= UINT64_C(0x94d049bb133111eb);
    k ^= k >> 31;
    return (size_t)k & mask;
}

static int map_rehash(IntMap *mp, size_t cap) {
    if (cap < 16 || (cap & (cap - 1)) != 0 ||
        cap > SIZE_MAX / sizeof(uint64_t) || cap > SIZE_MAX / sizeof(int)) return 0;
    uint64_t *keys = (uint64_t *)malloc(sizeof(uint64_t) * cap);
    int *vals = (int *)malloc(sizeof(int) * cap);
    if (!keys || !vals) { free(keys); free(vals); return 0; }
    for (size_t i = 0; i < cap; i++) keys[i] = UINT64_MAX;
    size_t mask = cap - 1;
    for (size_t i = 0; i < mp->cap; i++) {
        if (mp->keys[i] == UINT64_MAX) continue;
        size_t slot = map_hash(mp->keys[i], mask);
        while (keys[slot] != UINT64_MAX) slot = (slot + 1) & mask;
        keys[slot] = mp->keys[i];
        vals[slot] = mp->vals[i];
    }
    free(mp->keys);
    free(mp->vals);
    mp->keys = keys;
    mp->vals = vals;
    mp->cap = cap;
    mp->mask = mask;
    return 1;
}

static int map_init(IntMap *mp) {
    mp->keys = NULL;
    mp->vals = NULL;
    mp->cap = 0;
    mp->mask = 0;
    mp->n = 0;
    return map_rehash(mp, 1 << 16);
}

static int map_get(IntMap *mp, uint64_t k) {
    size_t i = map_hash(k, mp->mask);
    while (mp->keys[i] != UINT64_MAX) {
        if (mp->keys[i] == k) return mp->vals[i];
        i = (i + 1) & mp->mask;
    }
    return -1;
}

static int map_put(IntMap *mp, uint64_t k, int v) {
    if ((mp->n + 1) * 10 >= mp->cap * 7) {
        if (mp->cap > SIZE_MAX / 2 || !map_rehash(mp, mp->cap * 2)) return 0;
    }
    size_t i = map_hash(k, mp->mask);
    while (mp->keys[i] != UINT64_MAX) {
        if (mp->keys[i] == k) { mp->vals[i] = v; return 1; }
        i = (i + 1) & mp->mask;
    }
    mp->keys[i] = k;
    mp->vals[i] = v;
    mp->n++;
    return 1;
}
static void map_free(IntMap *mp) { free(mp->keys); free(mp->vals); }




#define MAX_DIRECTIONS 34

typedef struct {
    Scene *sc;
    Params *p;
    int dx[MAX_DIRECTIONS], dy[MAX_DIRECTIONS], dz[MAX_DIRECTIONS];
    int ndir;
} Planner;

static void planner_add_dir(Planner *pl, int x, int y, int z) {
    for (int i = 0; i < pl->ndir; i++)
        if (pl->dx[i] == x && pl->dy[i] == y && pl->dz[i] == z) return;
    if (pl->ndir >= MAX_DIRECTIONS) return;
    int i = pl->ndir++;
    pl->dx[i] = x;
    pl->dy[i] = y;
    pl->dz[i] = z;
}

static void planner_init(Planner *pl, Scene *sc, Params *p) {
    pl->sc = sc; pl->p = p;
    pl->ndir = 0;
    for (int a = -1; a <= 1; a++)
        for (int b = -1; b <= 1; b++)
            for (int c = -1; c <= 1; c++) {
                if (a == 0 && b == 0 && c == 0) continue;
                planner_add_dir(pl, a, b, c);
            }
    double angle = p->maxClimbAngle * M_PI / 180.0;
    int horizontalCells = (int)ceil(1.0 / tan(angle));
    if (horizontalCells > 1) {
        for (int sign = -1; sign <= 1; sign += 2)
            for (int side = -1; side <= 1; side += 2) {
                planner_add_dir(pl, sign * horizontalCells, 0, side);
                planner_add_dir(pl, 0, sign * horizontalCells, side);
            }
    }
}

static double planner_h(Planner *pl, int *a, int *b) {
    double dxm = (a[0] - b[0]) * pl->p->res;
    double dym = (a[1] - b[1]) * pl->p->res;
    double dzm = (b[2] - a[2]) * pl->p->res;
    double weight = dzm > 0 ? pl->p->climbTimeWeight : pl->p->descentTimeWeight;
    return fmax(hypot(dxm, dym) / pl->p->maxSpeed,
                fabs(dzm) / pl->p->climbSpeed * weight);
}


static int *nearest_free(Planner *pl, int *c) {
    Scene *sc = pl->sc;
    if (sc_free(sc, c[0], c[1], c[2])) return c;
    for (int r = 1; r <= 60; r++)
        for (int a = -r; a <= r; a++)
            for (int b = -r; b <= r; b++)
                for (int d = -r; d <= r; d++) {
                    if (abs(a) != r && abs(b) != r && abs(d) != r) continue;
                    int x = c[0] + a, y = c[1] + b, z = c[2] + d;
                    if (sc_in_grid(sc, x, y, z) && sc_free(sc, x, y, z)) {
                        int *best = (int *)malloc(sizeof(int) * 3);
                        if (!best) return NULL;
                        best[0] = x; best[1] = y; best[2] = z; return best;
                    }
                }
    return NULL;
}



typedef struct { Node *pool; int n; } NodePool;

static uint64_t state_key(Scene *sc, int x, int y, int z) {
    return (uint64_t)(unsigned int)sc_idx(sc, x, y, z);
}

static int astar(Planner *pl, int *s, int *g, double w, NodePool *out) {
    Scene *sc = pl->sc;
    Params *p = pl->p;
    out->pool = NULL;
    out->n = 0;
    Node *pool = (Node *)malloc(sizeof(Node) * 65536);
    int poolCap = 65536, poolN = 0;
    IntMap index;
    if (!pool || !map_init(&index)) { free(pool); return -1; }
    MinHeap open;
    if (!heap_init(&open, 65536)) {
        map_free(&index); free(pool); return -1;
    }

    Node start; start.x = s[0]; start.y = s[1]; start.z = s[2];
    start.parent = -1; start.g = 0;
    start.f = w * planner_h(pl, s, g);
    pool[poolN] = start; int startId = poolN++;
    start.id = startId;
    pool[startId] = start;
    if (!heap_push(&open, start)) {
        heap_free(&open); map_free(&index); free(pool); return -1;
    }
    if (!map_put(&index, state_key(sc, s[0], s[1], s[2]), startId)) {
        heap_free(&open); map_free(&index); free(pool); return -1;
    }

    long expansions = 0;
    int goalId = -1;
    while (!heap_empty(&open) && expansions < p->maxExpansions) {
        Node cur = heap_pop(&open);
        uint64_t ck = state_key(sc, cur.x, cur.y, cur.z);
        int idxInMap = map_get(&index, ck);
        if (idxInMap < 0 || idxInMap != cur.id) continue;
        expansions++;
        if (cur.x == g[0] && cur.y == g[1] && cur.z == g[2]) { goalId = idxInMap; break; }

        for (int d = 0; d < pl->ndir; d++) {
            int nx = cur.x + pl->dx[d], ny = cur.y + pl->dy[d], nz = cur.z + pl->dz[d];
            if (!sc_in_grid(sc, nx, ny, nz)) continue;
            if (!sc_free(sc, nx, ny, nz)) continue;
            Vec3 a = sc_cell_center(sc, cur.x, cur.y, cur.z);
            Vec3 b = sc_cell_center(sc, nx, ny, nz);
            if (!sc_segment_free(sc, a, b, sc->minV)) continue;

            double step = sc_travel_cost(sc, a, b);
            if (!isfinite(step) || step >= INF_DBL) continue;
            double ng = cur.g + step;
            int nb[3] = { nx, ny, nz };
            uint64_t nk = state_key(sc, nx, ny, nz);
            int ex = map_get(&index, nk);
            if (ex >= 0 && pool[ex].g <= ng) continue;

            if (poolN >= poolCap) {
                if (poolCap > INT_MAX / 2) {
                    heap_free(&open); map_free(&index); free(pool); return -1;
                }
                int nextCap = poolCap * 2;
                Node *next = (Node *)realloc(pool, sizeof(Node) * (size_t)nextCap);
                if (!next) {
                    heap_free(&open); map_free(&index); free(pool); return -1;
                }
                pool = next;
                poolCap = nextCap;
            }
            Node nn; nn.x = nx; nn.y = ny; nn.z = nz;
            nn.parent = idxInMap;   
            nn.g = ng;
            nn.f = ng + w * planner_h(pl, nb, g);
            nn.id = poolN;
            pool[poolN] = nn; int nnId = poolN++;
            if (!heap_push(&open, nn) || !map_put(&index, nk, nnId)) {
                heap_free(&open); map_free(&index); free(pool); return -1;
            }
        }
    }
    heap_free(&open); map_free(&index);
    out->pool = pool; out->n = poolN;
    if (pl->p->verbose)
        printf("  [anytime] w=%.2f 扩展=%ld%s\n", w, expansions, goalId < 0 ? " (未达终点)" : "");
    return goalId;
}


typedef struct { Vec3 *p; int n; } Path;

static Path reconstruct(Planner *pl, Node *pool, int goalId, Vec3 start, Vec3 goal) {
    Scene *sc = pl->sc;
    Vec3 *rev = (Vec3 *)malloc(sizeof(Vec3) * 1024);
    if (!rev) { Path empty = { NULL, 0 }; return empty; }
    int revCap = 1024, n = 0;
    int id = goalId;
    while (id >= 0) {
        if (n >= revCap) {
            if (revCap > INT_MAX / 2) { free(rev); Path empty = { NULL, 0 }; return empty; }
            int nextCap = revCap * 2;
            Vec3 *next = (Vec3 *)realloc(rev, sizeof(Vec3) * (size_t)nextCap);
            if (!next) { free(rev); Path empty = { NULL, 0 }; return empty; }
            rev = next;
            revCap = nextCap;
        }
        rev[n++] = sc_cell_center(sc, pool[id].x, pool[id].y, pool[id].z);
        id = pool[id].parent;
    }
    
    Vec3 *fwd = (Vec3 *)malloc(sizeof(Vec3) * n);
    if (!fwd) { free(rev); Path empty = { NULL, 0 }; return empty; }
    for (int i = 0; i < n; i++) fwd[i] = rev[n - 1 - i];
    free(rev);
    if (n == 1 && v_dist(start, goal) > 1e-9) {
        Vec3 *endpoints = (Vec3 *)malloc(sizeof(Vec3) * 2);
        if (!endpoints) { free(fwd); Path empty = { NULL, 0 }; return empty; }
        endpoints[0] = start;
        endpoints[1] = goal;
        free(fwd);
        fwd = endpoints;
        n = 2;
    } else if (n >= 2) {
        fwd[0] = start;
        fwd[n - 1] = goal;
    } else {
        fwd[0] = start;
    }
    Path path; path.p = fwd; path.n = n; return path;
}

static double path_cost(Scene *sc, Path *path) {
    double t = 0;
    for (int i = 1; i < path->n; i++) t += sc_travel_cost(sc, path->p[i - 1], path->p[i]);
    return t;
}




static Path straighten(Scene *sc, Path *in) {
    Vec3 *out = (Vec3 *)malloc(sizeof(Vec3) * (in->n > 0 ? in->n : 1));
    if (!out) { Path empty = { NULL, 0 }; return empty; }
    int on = 0;
    out[on++] = in->p[0];
    int i = 0;
    while (i < in->n - 1) {
        int best = i + 1;
        for (int j = in->n - 1; j > i + 1; j--) {
            if (sc_travel_time(sc, in->p[i], in->p[j]) < INF_DBL &&
                sc_segment_free(sc, in->p[i], in->p[j], sc->minV)) { best = j; break; }
        }
        out[on++] = in->p[best];
        i = best;
    }
    Path r; r.p = out; r.n = on; return r;
}

static int path_append(Vec3 **points, int *n, int *cap, Vec3 point) {
    if (*n == *cap) {
        if (*cap > INT_MAX / 2) return 0;
        int nextCap = *cap ? *cap * 2 : 16;
        Vec3 *next = (Vec3 *)realloc(*points, sizeof(Vec3) * (size_t)nextCap);
        if (!next) return 0;
        *points = next;
        *cap = nextCap;
    }
    (*points)[(*n)++] = point;
    return 1;
}

static Vec3 rotate_about_axis(Vec3 v, Vec3 axis, double angle) {
    return v_add(v_add(v_mul(v, cos(angle)), v_mul(v_cross(axis, v), sin(angle))),
                 v_mul(axis, v_dot(axis, v) * (1 - cos(angle))));
}

static Path smooth(Params *p, Path *in) {
    if (in->n < 3 || (!p->jerkLimit && p->minTurnRadius <= 0)) {
        Path r = { in->p, in->n }; return r;
    }
    Vec3 *out = NULL;
    int on = 0, cap = 0;
    if (!path_append(&out, &on, &cap, in->p[0])) {
        Path empty = { NULL, 0 }; return empty;
    }
    double filletRadius = p->minTurnRadius > 0 ? p->minTurnRadius + 0.01 : p->res * 1.5;
    double maxSpacing = fmin(p->res * 0.25, 0.25);
    if (maxSpacing <= 0) maxSpacing = 0.25;
    for (int i = 1; i < in->n - 1; i++) {
        Vec3 a = in->p[i - 1], b = in->p[i], c = in->p[i + 1];
        Vec3 v1 = v_normalize(v_sub(b, a)), v2 = v_normalize(v_sub(c, b));
        double angle = acos(clamp_d(v_dot(v1, v2), -1.0, 1.0));
        double angleDeg = angle * 180.0 / M_PI;
        int shouldRound = p->minTurnRadius > 0 ||
                          (p->jerkLimit && angleDeg > p->maxTurnDeg);
        if (!shouldRound || angle < 1e-6) {
            if (!path_append(&out, &on, &cap, b)) goto allocation_failure;
            continue;
        }
        double lenIn = v_dist(a, b), lenOut = v_dist(b, c);
        double tangent = filletRadius * tan(angle * 0.5);
        if (!isfinite(tangent) || tangent > 0.45 * fmin(lenIn, lenOut)) {
            if (!path_append(&out, &on, &cap, b)) goto allocation_failure;
            continue;
        }
        Vec3 normal = v_normalize(v_cross(v1, v2));
        if (v_norm2(normal) < 1e-12) {
            if (!path_append(&out, &on, &cap, b)) goto allocation_failure;
            continue;
        }
        Vec3 p1 = v_sub(b, v_mul(v1, tangent));
        Vec3 p2 = v_add(b, v_mul(v2, tangent));
        Vec3 center = v_add(p1, v_mul(v_cross(normal, v1), filletRadius));
        Vec3 radial = v_sub(p1, center);
        double arcSampleCount = ceil(angle * filletRadius / maxSpacing);
        if (!isfinite(arcSampleCount) || arcSampleCount > INT_MAX) {
            if (!path_append(&out, &on, &cap, b)) goto allocation_failure;
            continue;
        }
        int arcSteps = (int)arcSampleCount;
        if (arcSteps < 1) arcSteps = 1;
        if (!path_append(&out, &on, &cap, p1)) goto allocation_failure;
        for (int step = 1; step <= arcSteps; step++) {
            Vec3 q = step == arcSteps ? p2 :
                v_add(center, rotate_about_axis(radial, normal, angle * step / arcSteps));
            if (!path_append(&out, &on, &cap, q)) goto allocation_failure;
        }
    }
    if (!path_append(&out, &on, &cap, in->p[in->n - 1])) goto allocation_failure;
    Path r = { out, on };
    return r;

allocation_failure:
    free(out);
    Path empty = { NULL, 0 };
    return empty;
}

static Path simplify(Path *in) {
    Vec3 *out = (Vec3 *)malloc(sizeof(Vec3) * (in->n > 0 ? in->n : 1));
    if (!out) { Path empty = { NULL, 0 }; return empty; }
    int on = 0;
    for (int i = 0; i < in->n; i++) {
        if (on > 0 && v_dist(out[on - 1], in->p[i]) < 1e-6) continue;
        out[on++] = in->p[i];
    }
    
    Vec3 *tmp = (Vec3 *)malloc(sizeof(Vec3) * (on > 0 ? on : 1));
    if (!tmp) { free(out); Path empty = { NULL, 0 }; return empty; }
    int tn = 0;
    for (int i = 0; i < on; i++) {
        while (tn >= 2) {
            Vec3 ab = v_sub(tmp[tn - 1], tmp[tn - 2]);
            Vec3 bc = v_sub(out[i], tmp[tn - 1]);
            double cr = v_norm(v_cross(ab, bc));
            if (cr >= 1e-6 || v_dot(ab, bc) <= 0) break;
            tn--;
        }
        tmp[tn++] = out[i];
    }
    free(out);
    Path r; r.p = tmp; r.n = tn; return r;
}

static Path postprocess_run(Scene *sc, Params *p, Path *raw) {
    Path a = straighten(sc, raw);
    if (!a.p) { Path empty = { NULL, 0 }; return empty; }
    Path b = straighten(sc, &a);
    free(a.p);
    if (!b.p) { Path empty = { NULL, 0 }; return empty; }
    Path c = smooth(p, &b);
    if (!c.p) { free(b.p); Path empty = { NULL, 0 }; return empty; }
    Path d = simplify(&c);
    if (b.p != c.p) free(b.p);
    free(c.p);
    return d;
}






















#define COV_MAX_SAMPLES       4000
#define COV_MAX_ANCHORS       700
#define COV_MAX_VIEWPOINTS    6000
#define COV_MAX_SHOTS         400
#define COV_GREEDY_VARIANTS   6
#define COV_TOP_ORDER         3
#define COV_LS_ITERS          24
#define COV_LS_REPLACE        80
#define COV_LS_MERGE          40
#define COV_EST_DETOUR        1.6
#define COV_RAY_EPS           0.05
#define COV_MULTI_VIEW_ANGLE_DEG 15.0






#define MAX_DRONES 8
static int ND = 1;

typedef struct {
    int buildingId, sampleCount;
} ShotBuildingCoverage;

typedef struct {
    int fixedRow, sharedTracks, tiles, cells; /* One-based row in the ORIGINAL fixed route. */
    Vec3 target;
    double angleDeg;
} DetailPartner;

typedef struct {
    Vec3  start, goal;
    unsigned char *isShot;  
    int   waypointCount, shotCount, coveredSamples;
    Vec3  *shotPos, *shotAim;
    double *shotDist, *shotTime;
    unsigned char *infill;
    DetailPartner *partners;
    int   *shotCoverCount, *shotUnique, *shotIdxInPath;
    ShotBuildingCoverage **shotBuildingCoverage;
    int *shotBuildingCount;
    double length, flightTime, shotTimeSum, totalTime, minClear;
} DroneResult;

typedef struct {
    char *name;
    int sampleCount, effectiveSampleCount, effectiveCoveredSamples, coveredSamples;
    int requiredSamples, unreachableSamples;
} BuildingCoverage;

typedef struct {
    int    enabled, fixedShots, targetMet, infillShots, infillPairs;
    double baselineSeconds;
    int    sampleCount, effectiveSampleCount, effectiveCoveredSamples;
    int    unionCovered, required, unreachable, overlap, multiViewCovered;
    int    droneCovered[MAX_DRONES];
    double ratio, effectiveRatio;
    double fovDeg, maxRange, sampleStep, incidenceDeg;
    double pitchLimitDeg;
    int buildingCount;
    BuildingCoverage *buildings;
    double shotBase, shotRate, shotDistMin, shotDistMax;
    double flightTimeSum, shotTimeSum, totalTimeSum, makespan;
    DroneResult d[MAX_DRONES];
} CoverNResult;

static void drone_result_free(DroneResult *d) {
    if (d->shotBuildingCoverage)
        for (int i = 0; i < d->shotCount; i++) free(d->shotBuildingCoverage[i]);
    free(d->partners); free(d->infill); free(d->isShot); free(d->shotPos); free(d->shotAim);
    free(d->shotDist); free(d->shotTime);
    free(d->shotCoverCount); free(d->shotUnique); free(d->shotIdxInPath);
    free(d->shotBuildingCoverage); free(d->shotBuildingCount);
    memset(d, 0, sizeof(*d));
}
static void coverage_resultN_free(CoverNResult *c) {
    if (!c) return;
    for (int k = 0; k < ND; k++) drone_result_free(&c->d[k]);
    if (c->buildings)
        for (int i = 0; i < c->buildingCount; i++) free(c->buildings[i].name);
    free(c->buildings);
    memset(c, 0, sizeof(*c));
}

typedef struct { Vec3 p, n; int building; } Sample;
typedef struct {
    Vec3 p, aim;
    double dist, shotT, fixedFov;
    int anchor, coverCount, infill;
    DetailPartner partner;
    unsigned char *cover;   
} View;

typedef struct {
    Sample *s; int ns;
    View   *v; int nv;
    double  step;
    int    *cCount;   
    int    *cStart;   
    int    *cList;    
    int     required, unreachable, effective;
    int     buildingCount;
    double  requiredRatio;
    int    *buildingSamples, *buildingEffective, *buildingRequired;
    int    *buildingCoveredScratch;
} CovWork;

static void cov_work_free(CovWork *w) {
    if (!w) return;
    for (int i = 0; i < w->nv; i++) free(w->v[i].cover);
    free(w->s); free(w->v); free(w->cCount); free(w->cStart); free(w->cList);
    free(w->buildingSamples); free(w->buildingEffective);
    free(w->buildingRequired); free(w->buildingCoveredScratch);
    memset(w, 0, sizeof(*w));
}


typedef struct { uint64_t *keys; size_t cap, mask; } U64Set;

static int u64set_init(U64Set *s, int bits) {
    s->cap = (size_t)1 << bits;
    s->mask = s->cap - 1;
    s->keys = (uint64_t *)malloc(sizeof(uint64_t) * s->cap);
    if (!s->keys) return 0;
    for (size_t i = 0; i < s->cap; i++) s->keys[i] = UINT64_MAX;
    return 1;
}
static void u64set_free(U64Set *s) { free(s->keys); s->keys = NULL; }
static int u64set_add(U64Set *s, uint64_t k) {
    if (k == UINT64_MAX) k--;
    size_t i = map_hash(k, s->mask);
    while (s->keys[i] != UINT64_MAX) {
        if (s->keys[i] == k) return 0;   
        i = (i + 1) & s->mask;
    }
    s->keys[i] = k;
    return 1;                            
}
static uint64_t qhash(const long long *q, int n) {
    uint64_t h = UINT64_C(1469598103934665603);
    for (int i = 0; i < n; i++) {
        h ^= (uint64_t)q[i];
        h *= UINT64_C(1099511628211);
    }
    return h == UINT64_MAX ? h - 1 : h;
}
static uint64_t point_key(Vec3 p, double q, int building) {
    long long a[4] = { llround(p.x / q), llround(p.y / q), llround(p.z / q), building };
    return qhash(a, 4);
}
static uint64_t pair_key(Vec3 a, Vec3 b, double q) {
    long long v[6] = { llround(a.x / q), llround(a.y / q), llround(a.z / q),
                       llround(b.x / q), llround(b.y / q), llround(b.z / q) };
    return qhash(v, 6);
}


static int ray_tri_hit_t(Vec3 o, Vec3 d, Vec3 a, Vec3 b, Vec3 c, double *t) {
    Vec3 e1 = v_sub(b, a), e2 = v_sub(c, a), h = v_cross(d, e2);
    double det = v_dot(e1, h);
    if (fabs(det) < 1e-10) return 0;
    double inv = 1.0 / det;
    Vec3 s = v_sub(o, a);
    double u = inv * v_dot(s, h);
    if (u < 0 || u > 1) return 0;
    Vec3 q = v_cross(s, e1);
    double vv = inv * v_dot(d, q);
    if (vv < 0 || u + vv > 1) return 0;
    double tt = inv * v_dot(e2, q);
    if (tt <= 0) return 0;
    *t = tt;
    return 1;
}
static int ray_blocked_rec(Bvh *b, int node, Vec3 o, Vec3 d, double maxT) {
    if (!ray_box_hit(b, node, o, d)) return 0;
    if (b->lo[node] >= 0) {
        for (int i = b->lo[node]; i < b->hi[node]; i++) {
            int f = b->faceIdx[i] * 3;
            double t;
            if (ray_tri_hit_t(o, d, b->verts[b->faces[f]],
                              b->verts[b->faces[f + 1]],
                              b->verts[b->faces[f + 2]], &t) &&
                t > COV_RAY_EPS && t < maxT - COV_RAY_EPS) return 1;
        }
        return 0;
    }
    double dl = b->left[node]  >= 0 ? box_dist2_node(b, b->left[node], o)  : INF_DBL;
    double dr = b->right[node] >= 0 ? box_dist2_node(b, b->right[node], o) : INF_DBL;
    if (dl <= dr) {
        if (b->left[node]  >= 0 && ray_blocked_rec(b, b->left[node], o, d, maxT)) return 1;
        if (b->right[node] >= 0 && ray_blocked_rec(b, b->right[node], o, d, maxT)) return 1;
    } else {
        if (b->right[node] >= 0 && ray_blocked_rec(b, b->right[node], o, d, maxT)) return 1;
        if (b->left[node]  >= 0 && ray_blocked_rec(b, b->left[node], o, d, maxT)) return 1;
    }
    return 0;
}
static int ray_blocked(Bvh *b, Vec3 o, Vec3 dir, double maxT) {
    if (b->root < 0 || maxT <= COV_RAY_EPS * 2) return 0;
    return ray_blocked_rec(b, b->root, o, dir, maxT);
}


static int build_samples(Scene *sc, Params *p, CovWork *w) {
    Mesh *m = &sc->mesh;
    int nf = m->nfaces / 3;
    if (nf <= 0) return 0;
    w->buildingCount = m->nBuildings;
    w->requiredRatio = p->effectiveCoverageRatio;
    if (w->buildingCount <= 0) return 0;
    w->buildingSamples = (int *)calloc((size_t)w->buildingCount, sizeof(int));
    w->buildingEffective = (int *)calloc((size_t)w->buildingCount, sizeof(int));
    w->buildingRequired = (int *)calloc((size_t)w->buildingCount, sizeof(int));
    w->buildingCoveredScratch = (int *)calloc((size_t)w->buildingCount, sizeof(int));
    if (!w->buildingSamples || !w->buildingEffective || !w->buildingRequired ||
        !w->buildingCoveredScratch) return 0;
    Vec3 *nrm = (Vec3 *)malloc(sizeof(Vec3) * (size_t)nf);
    double *area = (double *)malloc(sizeof(double) * (size_t)nf);
    unsigned char *skip = (unsigned char *)calloc((size_t)nf, 1);
    double *buildingArea = (double *)calloc((size_t)w->buildingCount, sizeof(double));
    int *sampleBudget = (int *)calloc((size_t)w->buildingCount, sizeof(int));
    if (!nrm || !area || !skip || !buildingArea || !sampleBudget) {
        free(nrm); free(area); free(skip); free(buildingArea); free(sampleBudget);
        return 0;
    }

    double totalArea = 0;
    for (int f = 0; f < nf; f++) {
        int fb = f * 3;
        Vec3 a = m->verts[m->faces[fb]], b = m->verts[m->faces[fb + 1]], c = m->verts[m->faces[fb + 2]];
        Vec3 cr = v_cross(v_sub(b, a), v_sub(c, a));
        double len = v_norm(cr);
        if (len < 1e-12) { skip[f] = 1; area[f] = 0; nrm[f] = v3(0, 0, 1); continue; }
        Vec3 n = v_mul(cr, 1.0 / len);
        Vec3 mid = v_mul(v_add(v_add(a, b), c), 1.0 / 3.0);
        
        if (mesh_is_inside(&sc->bvh, v_add(mid, v_mul(n, 0.02)))) n = v_mul(n, -1.0);
        nrm[f] = n;
        area[f] = len * 0.5;
        
        if (mid.z <= 0.05 && n.z < -0.5) skip[f] = 1;
        if (!skip[f]) {
            int building = m->faceBuilding[f];
            if (building < 0 || building >= w->buildingCount) {
                free(nrm); free(area); free(skip); free(buildingArea); free(sampleBudget);
                return 0;
            }
            totalArea += area[f];
            buildingArea[building] += area[f];
        }
    }
    if (totalArea <= 0) {
        free(nrm); free(area); free(skip); free(buildingArea); free(sampleBudget);
        return 0;
    }
    if (w->buildingCount > COV_MAX_SAMPLES) {
        fprintf(stderr, "建筑对象数量超过最大采样点数 %d\n", COV_MAX_SAMPLES);
        free(nrm); free(area); free(skip); free(buildingArea); free(sampleBudget);
        return 0;
    }
    int extraBudget = COV_MAX_SAMPLES - w->buildingCount;
    for (int building = 0; building < w->buildingCount; building++)
        sampleBudget[building] = 1 + (int)(extraBudget * buildingArea[building] / totalArea);

    double step = p->coverSampleStep > 0 ? p->coverSampleStep : p->res;
    if (step <= 0) step = 1.0;
    if (totalArea / (step * step) > COV_MAX_SAMPLES)
        step = sqrt(totalArea / COV_MAX_SAMPLES) * 1.03;
    w->step = step;

    w->s = (Sample *)malloc(sizeof(Sample) * (COV_MAX_SAMPLES + 8));
    U64Set seen;
    if (!w->s || !u64set_init(&seen, 15)) {
        free(w->s); w->s = NULL; free(nrm); free(area); free(skip);
        free(buildingArea); free(sampleBudget); return 0;
    }
    double q = fmax(step * 0.25, 0.01);
    for (int f = 0; f < nf && w->ns < COV_MAX_SAMPLES; f++) {
        if (skip[f]) continue;
        int building = m->faceBuilding[f];
        if (building < 0 || building >= w->buildingCount) {
            u64set_free(&seen); free(nrm); free(area); free(skip);
            free(buildingArea); free(sampleBudget);
            return 0;
        }
        if (w->buildingSamples[building] >= sampleBudget[building]) continue;
        int fb = f * 3;
        Vec3 a = m->verts[m->faces[fb]], b = m->verts[m->faces[fb + 1]], c = m->verts[m->faces[fb + 2]];
        int div = (int)ceil(sqrt(area[f]) / step);
        if (div < 1) div = 1;
        if (div > 48) div = 48;
        for (int i = 0; i <= div && w->ns < COV_MAX_SAMPLES &&
                         w->buildingSamples[building] < sampleBudget[building]; i++) {
            for (int j = 0; j <= div - i && w->ns < COV_MAX_SAMPLES &&
                             w->buildingSamples[building] < sampleBudget[building]; j++) {
                double u = (double)i / div, v = (double)j / div, t = 1.0 - u - v;
                Vec3 pt = v_add(v_add(v_mul(a, t), v_mul(b, u)), v_mul(c, v));
                if (!u64set_add(&seen, point_key(pt, q, building))) continue;
                w->s[w->ns].p = pt;
                w->s[w->ns].n = nrm[f];
                w->s[w->ns].building = building;
                w->buildingSamples[building]++;
                w->ns++;
            }
        }
    }
    u64set_free(&seen);
    free(nrm); free(area); free(skip); free(buildingArea); free(sampleBudget);
    return w->ns > 0;
}


/* Both global coverage and local reconstruction requests use the same optical tests. */
static int sees_sample(Scene *sc, const Params *p, const View *v, const Sample *sample,
                       double cosHalf, double cosInc, Vec3 *direction, double *distance) {
    Vec3 delta = v_sub(sample->p, v->p);
    *distance = v_norm(delta);
    if (*distance < 1e-6 || *distance > p->coverMaxRange) return 0;
    *direction = v_mul(delta, 1.0 / *distance);
    return v_dot(*direction, v->aim) >= cosHalf && v_dot(*direction, sample->n) <= -cosInc &&
           !ray_blocked(&sc->bvh, v->p, *direction, *distance);
}

static int measure_view(Scene *sc, Params *p, CovWork *w, View *v, double fov) {
    double cosHalf = cos(fov * 0.5 * M_PI / 180.0);
    double cosInc = cos(p->coverIncidenceDeg * M_PI / 180.0);
    v->cover = (unsigned char *)calloc((size_t)w->ns, 1);
    if (!v->cover) return 0;
    v->coverCount = 0;
    for (int si = 0; si < w->ns; si++) {
        Vec3 direction;
        double distance;
        if (sees_sample(sc, p, v, &w->s[si], cosHalf, cosInc, &direction, &distance)) {
            v->cover[si] = 1;
            v->coverCount++;
        }
    }
    return 1;
}

static int build_views(Scene *sc, Params *p, CovWork *w) {
    int levels = p->coverDistLevels;
    if (levels < 1) levels = 1;
    int dirs = 2;   
    int anchorBudget = COV_MAX_VIEWPOINTS / (levels * dirs);
    if (anchorBudget < 1) anchorBudget = 1;
    int maxAnchors = COV_MAX_ANCHORS < anchorBudget ? COV_MAX_ANCHORS : anchorBudget;
    int nonEmptyBuildings = 0;
    for (int b = 0; b < w->buildingCount; b++)
        if (w->buildingSamples[b] > 0) nonEmptyBuildings++;
    if (nonEmptyBuildings > maxAnchors) {
        fprintf(stderr, "建筑数量 %d 超过候选视点预算可保证的上限 %d\n",
                nonEmptyBuildings, maxAnchors);
        return 0;
    }
    int *anchors = (int *)malloc(sizeof(int) * (size_t)maxAnchors);
    if (!anchors) return 0;
    int anchorCount = 0, slots = maxAnchors, remainingSamples = w->ns;
    int remainingBuildings = nonEmptyBuildings;
    for (int building = 0; building < w->buildingCount; building++) {
        int sampleCount = w->buildingSamples[building];
        if (sampleCount == 0) continue;
        int budget = (int)((long long)slots * sampleCount / remainingSamples);
        if (budget < 1) budget = 1;
        int maxForBuilding = slots - (remainingBuildings - 1);
        if (budget > maxForBuilding) budget = maxForBuilding;
        if (budget > sampleCount) budget = sampleCount;
        for (int rank = 0; rank < budget; rank++) {
            int target = (int)((long long)rank * sampleCount / budget);
            int seen = 0;
            for (int si = 0; si < w->ns; si++) {
                if (w->s[si].building != building) continue;
                if (seen++ == target) {
                    anchors[anchorCount++] = si;
                    break;
                }
            }
        }
        slots -= budget;
        remainingSamples -= sampleCount;
        remainingBuildings--;
    }

    double dmin = p->coverShotDistMin, dmax = p->coverShotDistMax;
    if (dmax < dmin) dmax = dmin;
    int cap = COV_MAX_VIEWPOINTS + 8;
    w->v = (View *)malloc(sizeof(View) * (size_t)cap);
    U64Set seen;
    if (!w->v || !u64set_init(&seen, 16)) {
        free(anchors); free(w->v); w->v = NULL; return 0;
    }
    Vec3 up = v3(0, 0, 1);
    const double pitchLimit = p->coverPitchLimitDeg * M_PI / 180.0;
    const double roofRise = sin(pitchLimit), roofRun = cos(pitchLimit);
    for (int anchor = 0; anchor < anchorCount && w->nv < COV_MAX_VIEWPOINTS; anchor++) {
        int ai = anchors[anchor];
        Vec3 q = w->s[ai].p, n = w->s[ai].n;
        /* A near-horizontal roof's normal can exceed the camera pitch limit.
           Use the two existing direction slots for opposing oblique views,
           rotating the pair across anchors to sample different sides. */
        int obliqueRoof = n.z > 0.9 && n.z > roofRise + 1e-9;
        for (int l = 0; l < levels && w->nv < COV_MAX_VIEWPOINTS; l++) {
            double d = levels == 1 ? dmin : dmin * pow(dmax / dmin, (double)l / (levels - 1));
            if (d > p->coverMaxRange * 0.98) d = p->coverMaxRange * 0.98;
            for (int li = 0; li < dirs && w->nv < COV_MAX_VIEWPOINTS; li++) {
                Vec3 dir = n;
                if (obliqueRoof) {
                    double azimuth = (anchor % 8) * M_PI / 8.0 + li * M_PI;
                    dir = v3(roofRun * cos(azimuth), roofRun * sin(azimuth), roofRise);
                } else if (li == 1) {
                    if (n.z > 0.9) continue;
                    dir = v_normalize(v_add(n, v_mul(up, 0.35)));
                }
                Vec3 vp = v_add(q, v_mul(dir, d));
                if (!sc_point_free(sc, vp)) continue;
                Vec3 aim = v_normalize(v_sub(q, vp));
                double da = v_dist(q, vp);
                double pitch = asin(clamp_d(aim.z, -1.0, 1.0)) * 180.0 / M_PI;
                if (fabs(pitch) > p->coverPitchLimitDeg + 1e-9) continue;
                if (ray_blocked(&sc->bvh, vp, aim, da)) continue;
                long long qv[6] = {
                    llround(vp.x * 2), llround(vp.y * 2), llround(vp.z * 2),
                    llround(aim.x * 20), llround(aim.y * 20), llround(aim.z * 20)
                };
                if (!u64set_add(&seen, qhash(qv, 6))) continue;
                View *v = &w->v[w->nv++];
                v->partner = (DetailPartner){0};
                v->p = vp; v->aim = aim; v->dist = d;
                v->shotT = p->coverShotBase + p->coverShotRate * d;
                v->infill = 0; v->anchor = ai; v->coverCount = 0; v->cover = NULL;
            }
        }
    }
    u64set_free(&seen);
    free(anchors);

    
    for (int vi = 0; vi < w->nv; vi++)
        if (!measure_view(sc, p, w, &w->v[vi], p->coverFovDeg)) return 0;
    int keep = 0;
    for (int vi = 0; vi < w->nv; vi++) {
        if (w->v[vi].coverCount == 0) { free(w->v[vi].cover); continue; }
        if (keep != vi) w->v[keep] = w->v[vi];
        keep++;
    }
    w->nv = keep;
    return 1;
}

static int build_cover_index(CovWork *w) {
    w->cCount = (int *)calloc((size_t)w->ns, sizeof(int));
    w->cStart = (int *)malloc(sizeof(int) * (size_t)(w->ns + 1));
    if (!w->cCount || !w->cStart) return 0;
    for (int vi = 0; vi < w->nv; vi++)
        for (int si = 0; si < w->ns; si++)
            if (w->v[vi].cover[si]) w->cCount[si]++;
    w->cStart[0] = 0;
    for (int si = 0; si < w->ns; si++) w->cStart[si + 1] = w->cStart[si] + w->cCount[si];
    int total = w->cStart[w->ns];
    w->cList = (int *)malloc(sizeof(int) * (size_t)(total > 0 ? total : 1));
    if (!w->cList) return 0;
    int *cur = (int *)malloc(sizeof(int) * (size_t)(w->ns + 1));
    if (!cur) return 0;
    memcpy(cur, w->cStart, sizeof(int) * (size_t)(w->ns + 1));
    for (int vi = 0; vi < w->nv; vi++)
        for (int si = 0; si < w->ns; si++)
            if (w->v[vi].cover[si]) w->cList[cur[si]++] = vi;
    free(cur);
    w->unreachable = 0;
    for (int si = 0; si < w->ns; si++) {
        int building = w->s[si].building;
        if (w->cCount[si] == 0) w->unreachable++;
        else w->buildingEffective[building]++;
    }
    /* 有效点规则：至少存在一个当前参数下满足净空、视线、量程和入射角约束的候选视点。
       没有任何可行候选视点的采样点视为几何难覆盖点，不计入有效覆盖率分母。 */
    w->effective = w->ns - w->unreachable;
    w->required = 0;
    for (int building = 0; building < w->buildingCount; building++) {
        int required = (int)ceil(w->buildingEffective[building] * w->requiredRatio);
        if (required < 1) required = 1;
        w->buildingRequired[building] = required;
        w->required += required;
    }
    return 1;
}




static Path postprocess_coverage(Scene *sc, Params *p, Path *raw,
                                 const int *keyIdx, int keyCount, int **outKey) {
    Path empty = { NULL, 0 };
    *outKey = NULL;
    if (!raw->p || raw->n < 2 || keyCount < 2) return empty;
    int *nk = (int *)malloc(sizeof(int) * (size_t)keyCount);
    Vec3 *all = NULL; int on = 0, cap = 0;
    if (!nk) return empty;
    nk[0] = 0;
    for (int seg = 0; seg + 1 < keyCount; seg++) {
        int a = keyIdx[seg], b = keyIdx[seg + 1];
        if (b <= a) { free(nk); free(all); return empty; }
        Path subRaw;
        subRaw.n = b - a + 1;
        subRaw.p = (Vec3 *)malloc(sizeof(Vec3) * (size_t)subRaw.n);
        if (!subRaw.p) { free(nk); free(all); return empty; }
        memcpy(subRaw.p, raw->p + a, sizeof(Vec3) * (size_t)subRaw.n);
        Path sub = postprocess_run(sc, p, &subRaw);
        free(subRaw.p);
        if (!sub.p || sub.n < 1) { free(sub.p); free(nk); free(all); return empty; }
        for (int i = seg == 0 ? 0 : 1; i < sub.n; i++)
            if (!path_append(&all, &on, &cap, sub.p[i])) {
                free(sub.p); free(nk); free(all); return empty;
            }
        free(sub.p);
        nk[seg + 1] = on - 1;
    }
    Path r; r.p = all; r.n = on;
    *outKey = nk;
    return r;
}

static int path_is_valid_coverage(Scene *sc, Path *path, const unsigned char *isShot) {
    if (!path->p || path->n < 1) return 0;
    for (int i = 0; i < path->n; i++)
        if (!sc_point_free(sc, path->p[i])) return 0;
    for (int i = 1; i < path->n; i++) {
        Vec3 a = path->p[i - 1], b = path->p[i];
        if (!sc_segment_free(sc, a, b, sc->minV) ||
            sc_travel_time(sc, a, b) >= INF_DBL) return 0;
    }
    if (sc->p.minTurnRadius > 0) {
        for (int i = 1; i + 1 < path->n; i++) {
            
            if (isShot && isShot[i]) continue;
            Vec3 in = v_sub(path->p[i], path->p[i - 1]);
            Vec3 out = v_sub(path->p[i + 1], path->p[i]);
            double lenIn = v_norm(in), lenOut = v_norm(out);
            if (lenIn < 1e-9 || lenOut < 1e-9) continue;
            double angle = acos(clamp_d(v_dot(in, out) / (lenIn * lenOut), -1.0, 1.0));
            double chord = fmin(lenIn, lenOut);
            double maxAngle = 2 * asin(fmin(1.0, chord / (2 * sc->p.minTurnRadius)));
            if (angle > maxAngle + 1e-8) return 0;
        }
    }
    return 1;
}







typedef struct {
    double est;
    int hasExact;
    double exact;
    Path path;          
} Leg;
typedef struct {
    IntMap map;
    Leg *legs; int n, cap;
    Scene *sc; Planner *pl;
    long exactBudget;   
} LegCache;

static void leg_cache_free(LegCache *lc) {
    for (int i = 0; i < lc->n; i++) free(lc->legs[i].path.p);
    free(lc->legs);
    map_free(&lc->map);
    memset(lc, 0, sizeof(*lc));
}


static double compute_leg_est(Scene *sc, Vec3 a, Vec3 b) {
    double horiz = hypot(b.x - a.x, b.y - a.y), vert = fabs(b.z - a.z);
    double weight = b.z > a.z ? sc->p.climbTimeWeight : sc->p.descentTimeWeight;
    double t = fmax(horiz / fmax(1e-6, sc->p.maxSpeed),
                    vert / fmax(1e-6, sc->p.climbSpeed) * weight);
    double ang = atan2(vert, horiz) * 180.0 / M_PI;
    


    if (ang > sc->p.maxClimbAngle + 1e-9) return t * 50.0;
    int detour = 0;
    Vec3 mid = v_mul(v_add(a, b), 0.5);
    double lim = sc->p.clearance + 2 * sc->p.res;
    if (mid.z < sc->p.clearance) detour = 1;
    Bvh *bv = &sc->bvh;
    if (bv->root >= 0) {
        int base = bv->root * 3;
        if (mid.x > bv->bmin[base] - lim && mid.x < bv->bmax[base] + lim &&
            mid.y > bv->bmin[base + 1] - lim && mid.y < bv->bmax[base + 1] + lim &&
            mid.z > bv->bmin[base + 2] - lim && mid.z < bv->bmax[base + 2] + lim)
            detour = 1;
    }
    return detour ? t * COV_EST_DETOUR : t;
}

static int nearest_free_copy(Planner *pl, Vec3 w, int out[3]) {
    int c[3];
    sc_world_to_cell(pl->sc, w, c);
    if (!sc_in_grid(pl->sc, c[0], c[1], c[2])) return 0;
    int *r = nearest_free(pl, c);
    if (!r) return 0;
    out[0] = r[0]; out[1] = r[1]; out[2] = r[2];
    if (r != c) free(r);
    return 1;
}

/* 爬升限制导致折返时，尝试用 A* 已发现的栅格连接两端；
   两段均须通过现有校验（包括中间点的最小转弯半径）。 */
static void try_climb_detour(Scene *sc, const NodePool *nodes, Vec3 a, Vec3 b, Path *path) {
    Vec3 points[3] = {a, {0, 0, 0}, b};
    Path candidate = {points, 3};
    for (int i = 0; i < nodes->n; i++) {
        const Node *node = &nodes->pool[i];
        points[1] = sc_cell_center(sc, node->x, node->y, node->z);
        if (!(path_cost(sc, &candidate) < INF_DBL) ||
            !path_is_valid_coverage(sc, &candidate, NULL)) continue;
        Vec3 *result = (Vec3 *)malloc(sizeof(points));
        if (result) {
            memcpy(result, points, sizeof(points));
            free(path->p);
            path->p = result;
            path->n = 3;
        }
        return;
    }
}

static void compute_leg_exact(LegCache *lc, Leg *L, Vec3 a, Vec3 b) {
    double t = sc_travel_time(lc->sc, a, b);
    if (isfinite(t) && t < INF_DBL && sc_segment_free(lc->sc, a, b, lc->sc->minV)) {
        Vec3 *pp = (Vec3 *)malloc(sizeof(Vec3) * 2);
        if (!pp) return;                 
        L->hasExact = 1; L->exact = sc_travel_cost(lc->sc, a, b);
        pp[0] = a; pp[1] = b;
        L->path.p = pp; L->path.n = 2;
        return;                          
    }
    if (lc->exactBudget == 0) return;
    if (lc->exactBudget > 0) lc->exactBudget--;
    L->hasExact = 1;
    L->exact = INF_DBL;
    L->path.p = NULL; L->path.n = 0;
    int cs[3], cg[3];
    if (!nearest_free_copy(lc->pl, a, cs) || !nearest_free_copy(lc->pl, b, cg)) return;
    int savedVerbose = lc->pl->p->verbose;
    long savedExp = lc->pl->p->maxExpansions;
    lc->pl->p->verbose = 0;
    lc->pl->p->maxExpansions = savedExp > 600000L ? 600000L : savedExp;
    NodePool out = { NULL, 0 };
    /* 陡升降使用未加权的启发式，让搜索保留更多可转弯的中间栅格。 */
    int gid = astar(lc->pl, cs, cg, t >= INF_DBL ? 1.0 : 1.25, &out);
    if (gid < 0) { free(out.pool); gid = astar(lc->pl, cs, cg, 2.0, &out); }
    lc->pl->p->verbose = savedVerbose;
    lc->pl->p->maxExpansions = savedExp;
    if (gid < 0) { free(out.pool); return; }
    Path rp = reconstruct(lc->pl, out.pool, gid, a, b);
    if (t >= INF_DBL && rp.p && !path_is_valid_coverage(lc->sc, &rp, NULL))
        try_climb_detour(lc->sc, &out, a, b, &rp);
    free(out.pool);
    if (!rp.p || rp.n < 1) { free(rp.p); return; }
    double c = path_cost(lc->sc, &rp);
    if (!isfinite(c) || c >= INF_DBL) { free(rp.p); return; }
    L->path = rp;
    L->exact = c;
}

static int leg_get(LegCache *lc, Vec3 a, Vec3 b) {
    uint64_t k = pair_key(a, b, 0.001);
    int idx = map_get(&lc->map, k);
    if (idx >= 0) return idx;
    if (lc->n == lc->cap) {
        int nc = lc->cap ? lc->cap * 2 : 1024;
        if (nc <= lc->cap) return -1;
        Leg *nl = (Leg *)realloc(lc->legs, sizeof(Leg) * (size_t)nc);
        if (!nl) return -1;
        lc->legs = nl; lc->cap = nc;
    }
    Leg *L = &lc->legs[lc->n];
    memset(L, 0, sizeof(*L));
    L->est = compute_leg_est(lc->sc, a, b);
    if (!map_put(&lc->map, k, lc->n)) return -1;
    return lc->n++;
}
static double leg_val(LegCache *lc, Vec3 a, Vec3 b, int exact) {
    int i = leg_get(lc, a, b);
    if (i < 0) return INF_DBL;
    Leg *L = &lc->legs[i];
    if (!exact) return L->est;
    if (!L->hasExact) {
        compute_leg_exact(lc, L, a, b);
        if (!L->hasExact) return INF_DBL;
    }
    return L->exact;
}
static int leg_path_copy(LegCache *lc, Vec3 a, Vec3 b, Path *out) {
    out->p = NULL; out->n = 0;
    int i = leg_get(lc, a, b);
    if (i < 0) return 0;
    Leg *L = &lc->legs[i];
    if (!L->hasExact) compute_leg_exact(lc, L, a, b);
    if (!L->hasExact || !L->path.p || L->path.n < 1) return 0;
    out->p = (Vec3 *)malloc(sizeof(Vec3) * (size_t)L->path.n);
    if (!out->p) return 0;
    memcpy(out->p, L->path.p, sizeof(Vec3) * (size_t)L->path.n);
    out->n = L->path.n;
    return 1;
}










typedef struct {
    int *a[MAX_DRONES];    
    int k[MAX_DRONES];     
} Sol;

static void sol_init(Sol *s) {
    for (int k = 0; k < ND; k++) { s->a[k] = NULL; s->k[k] = 0; }
}
static void sol_free(Sol *s) {
    for (int k = 0; k < ND; k++) free(s->a[k]);
    sol_init(s);
}


static int sol_alloc(Sol *s) {
    sol_init(s);
    for (int k = 0; k < ND; k++) {
        s->a[k] = (int *)malloc(sizeof(int) * COV_MAX_SHOTS);
        if (!s->a[k]) { sol_free(s); return 0; }
    }
    return 1;
}
static int sol_copy(Sol *dst, const Sol *src) {
    if (!sol_alloc(dst)) return 0;
    for (int k = 0; k < ND; k++) {
        memcpy(dst->a[k], src->a[k], sizeof(int) * (size_t)src->k[k]);
        dst->k[k] = src->k[k];
    }
    return 1;
}
static int sol_append(Sol *s, int drone, int vi) {
    if (s->k[drone] >= COV_MAX_SHOTS) return 0;
    s->a[drone][s->k[drone]++] = vi;
    return 1;
}
static void sol_remove_at(Sol *s, int drone, int pos) {
    for (int i = pos; i + 1 < s->k[drone]; i++) s->a[drone][i] = s->a[drone][i + 1];
    s->k[drone]--;
}
static int sol_insert_at(Sol *s, int drone, int pos, int vi) {
    if (s->k[drone] >= COV_MAX_SHOTS) return 0;
    for (int i = s->k[drone]; i > pos; i--) s->a[drone][i] = s->a[drone][i - 1];
    s->a[drone][pos] = vi;
    s->k[drone]++;
    return 1;
}
static int sol_contains(const Sol *s, int vi) {
    for (int k = 0; k < ND; k++)
        for (int i = 0; i < s->k[k]; i++) if (s->a[k][i] == vi) return 1;
    return 0;
}

static unsigned rnd_u(unsigned *s) {
    *s = (*s) * 1664525u + 1013904223u;
    return *s;
}

static double chain_time(LegCache *lc, CovWork *w, Vec3 start, Vec3 goal,
                         const int *seq, int k, int exact) {
    double t = 0;
    Vec3 prev = start;
    for (int i = 0; i < k; i++) {
        Vec3 cur = w->v[seq[i]].p;
        double c = leg_val(lc, prev, cur, exact);
        if (!isfinite(c) || c >= INF_DBL) return INF_DBL;
        t += c + w->v[seq[i]].shotT;
        prev = cur;
    }
    double c = leg_val(lc, prev, goal, exact);
    if (!isfinite(c) || c >= INF_DBL) return INF_DBL;
    return t + c;
}

static double sol_time(LegCache *lc, CovWork *w, Vec3 starts[MAX_DRONES],
                       Vec3 goals[MAX_DRONES], const Sol *s, int exact) {
    double sum = 0;
    for (int k = 0; k < ND; k++) {
        double t = chain_time(lc, w, starts[k], goals[k], s->a[k], s->k[k], exact);
        if (!isfinite(t) || t >= INF_DBL) return INF_DBL;
        sum += t;
    }
    return sum;   
}


static double chain_two_opt(LegCache *lc, CovWork *w, Vec3 start, Vec3 goal,
                            int *seq, int k, int exact, int maxPasses) {
    if (k < 2) return chain_time(lc, w, start, goal, seq, k, exact);
    for (int pass = 0; pass < maxPasses; pass++) {
        int improved = 0;
        for (int i = 0; i < k - 1; i++) {
            for (int j = i + 1; j < k; j++) {
                Vec3 A = i == 0 ? start : w->v[seq[i - 1]].p;
                Vec3 B = w->v[seq[i]].p;
                Vec3 C = w->v[seq[j]].p;
                Vec3 D = j + 1 == k ? goal : w->v[seq[j + 1]].p;
                double before = leg_val(lc, A, B, exact) + leg_val(lc, C, D, exact);
                double after  = leg_val(lc, A, C, exact) + leg_val(lc, B, D, exact);
                if (after + 1e-9 < before) {
                    for (int a = i, b = j; a < b; a++, b--) {
                        int t = seq[a]; seq[a] = seq[b]; seq[b] = t;
                    }
                    improved = 1;
                }
            }
        }
        if (!improved) break;
    }
    return chain_time(lc, w, start, goal, seq, k, exact);
}

static double sol_two_opt(LegCache *lc, CovWork *w, Vec3 starts[MAX_DRONES],
                          Vec3 goals[MAX_DRONES], Sol *s, int exact, int maxPasses) {
    double sum = 0;
    for (int k = 0; k < ND; k++) {
        double t = chain_two_opt(lc, w, starts[k], goals[k], s->a[k], s->k[k],
                                 exact, maxPasses);
        if (!isfinite(t) || t >= INF_DBL) return INF_DBL;
        sum += t;
    }
    return sum;
}




static int union_stats(CovWork *w, const Sol *s, unsigned char *cnt,
                       int droneCovered[MAX_DRONES], int *overlap) {
    memset(cnt, 0, (size_t)w->ns);
    for (int k = 0; k < ND; k++) {
        unsigned char bit = (unsigned char)(1u << k);
        for (int i = 0; i < s->k[k]; i++) {
            unsigned char *cv = w->v[s->a[k][i]].cover;
            for (int si = 0; si < w->ns; si++) if (cv[si]) cnt[si] |= bit;
        }
    }
    int uni = 0, ov = 0, dc[MAX_DRONES];
    for (int k = 0; k < ND; k++) dc[k] = 0;
    for (int si = 0; si < w->ns; si++) {
        unsigned char c = cnt[si];
        if (c) uni++;
        int bits = 0;
        unsigned char x = c;
        while (x) { bits += x & 1; x >>= 1; }
        if (bits >= 2) ov++;
        for (int k = 0; k < ND; k++) if (c & (1u << k)) dc[k]++;
    }
    if (droneCovered)
        for (int k = 0; k < ND; k++) droneCovered[k] = dc[k];
    if (overlap) *overlap = ov;
    return uni;
}

/* If this sample still lacks a qualifying pair, return its existing rays for infill scoring. */
static int sample_has_multiple_views(const CovWork *w, const Sol *route, int si,
                                     double cosAngle, double cosHalfAngle, Vec3 *directions, int *rayCount) {
    int count = 0;
    double minDot = 1.0;
    for (int k = 0; k < ND; k++) {
        for (int i = 0; i < route->k[k]; i++) {
            const View *shot = &w->v[route->a[k][i]];
            if (!shot->cover[si]) continue;
            const Vec3 direction = v_normalize(v_sub(shot->p, w->s[si].p));
            if (count > 0) {
                double dot = v_dot(directions[0], direction);
                if (dot <= cosAngle + 1e-12) return 1;
                minDot = fmin(minDot, dot);
            }
            directions[count++] = direction;
        }
    }
    if (rayCount) *rayCount = count;
    // Rays strictly within half the threshold of the first ray cannot qualify as a pair.
    if (minDot > cosHalfAngle + 1e-12) return 0;
    for (int i = 1; i < count; i++)
        for (int j = 1; j < i; j++)
            if (v_dot(directions[i], directions[j]) <= cosAngle + 1e-12) return 1;
    return 0;
}

static int coverage_flags_ok(CovWork *w, const unsigned char *covered) {
    memset(w->buildingCoveredScratch, 0,
           sizeof(int) * (size_t)w->buildingCount);
    for (int si = 0; si < w->ns; si++)
        if (covered[si]) w->buildingCoveredScratch[w->s[si].building]++;
    for (int building = 0; building < w->buildingCount; building++)
        if (w->buildingCoveredScratch[building] < w->buildingRequired[building])
            return 0;
    return 1;
}

static int union_ok(CovWork *w, const Sol *s, unsigned char *cnt, int required) {
    (void)required;
    union_stats(w, s, cnt, NULL, NULL);
    return coverage_flags_ok(w, cnt);
}










typedef struct { Sol s; double est; } TopSol;

static void top_offerN(TopSol *top, int ntop, const Sol *s, double est,
                       CovWork *w, unsigned char *cnt, int required) {
    if (!isfinite(est) || est >= INF_DBL) return;
    if (!union_ok(w, s, cnt, required)) return;
    int worst = -1;
    double wv = -1;
    for (int i = 0; i < ntop; i++) {
        if (!top[i].s.a[0]) { worst = i; wv = INF_DBL; break; }
        if (top[i].est > wv) { wv = top[i].est; worst = i; }
    }
    if (worst < 0 || !(est < wv)) return;
    sol_free(&top[worst].s);
    if (!sol_copy(&top[worst].s, s)) return;
    top[worst].est = est;
}

static void cover_sample_for_quota(CovWork *w, int si, unsigned char *covered,
                                   unsigned char *active, int *gain,
                                   int *buildingCovered) {
    if (!active[si]) return;
    int building = w->s[si].building;
    covered[si] = 1;
    active[si] = 0;
    buildingCovered[building]++;
    for (int t = w->cStart[si]; t < w->cStart[si + 1]; t++) {
        int vi = w->cList[t];
        if (gain[vi] > 0) gain[vi]--;
    }
    if (buildingCovered[building] != w->buildingRequired[building]) return;
    for (int sj = 0; sj < w->ns; sj++) {
        if (w->s[sj].building != building || !active[sj]) continue;
        active[sj] = 0;
        for (int t = w->cStart[sj]; t < w->cStart[sj + 1]; t++) {
            int vi = w->cList[t];
            if (gain[vi] > 0) gain[vi]--;
        }
    }
}


static int global_set_cover(CovWork *w, LegCache *lc, double lambda,
                            int jitter, unsigned *rng, int *list, int *n) {
    unsigned char *covered = (unsigned char *)calloc((size_t)w->ns, 1);
    unsigned char *active = (unsigned char *)malloc((size_t)w->ns);
    int *gain = (int *)malloc(sizeof(int) * (size_t)w->nv);
    if (!covered || !active || !gain) {
        free(covered); free(active); free(gain); return 0;
    }
    memset(active, 1, (size_t)w->ns);
    for (int vi = 0; vi < w->nv; vi++) gain[vi] = w->v[vi].coverCount;
    int *buildingCovered = (int *)calloc((size_t)w->buildingCount, sizeof(int));
    if (!buildingCovered) {
        free(covered); free(active); free(gain); return 0;
    }
    int k = 0, maxList = ND * COV_MAX_SHOTS;
    while (!coverage_flags_ok(w, covered) && k < maxList) {
        int best = -1;
        double bs = -1;
        for (int vi = 0; vi < w->nv; vi++) {
            if (gain[vi] <= 0) continue;
            double jf = jitter ? 0.85 + 0.30 * (rnd_u(rng) / (double)UINT_MAX) : 1.0;
            double sc = gain[vi] * jf / (w->v[vi].shotT + lambda + 0.25);
            if (sc > bs) { bs = sc; best = vi; }
        }
        if (best < 0) break;
        list[k++] = best;
        gain[best] = -1;
        unsigned char *cv = w->v[best].cover;
        for (int si = 0; si < w->ns; si++)
            if (cv[si] && !covered[si])
                cover_sample_for_quota(w, si, covered, active, gain, buildingCovered);
    }
    int ok = coverage_flags_ok(w, covered);
    free(covered); free(active); free(gain); free(buildingCovered);
    *n = k;
    (void)lc;
    return ok;
}


static int greedy_joint(CovWork *w, LegCache *lc, Vec3 starts[MAX_DRONES],
                        Vec3 goals[MAX_DRONES], double lambda, int jitter,
                        int forceAll, unsigned *rng, Sol *out) {
    unsigned char *covered = (unsigned char *)calloc((size_t)w->ns, 1);
    unsigned char *active = (unsigned char *)malloc((size_t)w->ns);
    int *gain = (int *)malloc(sizeof(int) * (size_t)w->nv);
    int *buildingCovered = (int *)calloc((size_t)w->buildingCount, sizeof(int));
    if (!covered || !active || !gain || !buildingCovered || !sol_alloc(out)) {
        free(covered); free(active); free(gain); free(buildingCovered); return 0;
    }
    memset(active, 1, (size_t)w->ns);
    for (int vi = 0; vi < w->nv; vi++) gain[vi] = w->v[vi].coverCount;
    int last[MAX_DRONES];
    double back[MAX_DRONES];
    for (int k = 0; k < ND; k++) {
        last[k] = -1;
        back[k] = leg_val(lc, starts[k], goals[k], 0);
    }
    int steps = 0;
    while (!coverage_flags_ok(w, covered) && steps < ND * COV_MAX_SHOTS) {
        int bestV = -1, bestK = -1;
        double bs = -1;
        for (int vi = 0; vi < w->nv; vi++) {
            if (gain[vi] <= 0) continue;
            double jf = jitter ? 0.85 + 0.30 * (rnd_u(rng) / (double)UINT_MAX) : 1.0;
            for (int k = 0; k < ND; k++) {
                
                if (forceAll && ND > 1 && steps < ND && out->k[k] > 0) continue;
                Vec3 from = last[k] >= 0 ? w->v[last[k]].p : starts[k];
                double add = leg_val(lc, from, w->v[vi].p, 0) +
                             leg_val(lc, w->v[vi].p, goals[k], 0) - back[k];
                if (add < 0) add = 0;
                double denom = w->v[vi].shotT + lambda * add + 0.25;
                double sc = gain[vi] * jf / denom;
                if (sc > bs) { bs = sc; bestV = vi; bestK = k; }
            }
        }
        if (bestV < 0) break;
        if (!sol_append(out, bestK, bestV)) break;
        last[bestK] = bestV;
        back[bestK] = leg_val(lc, w->v[bestV].p, goals[bestK], 0);
        gain[bestV] = -1;
        unsigned char *cv = w->v[bestV].cover;
        for (int si = 0; si < w->ns; si++)
            if (cv[si] && !covered[si])
                cover_sample_for_quota(w, si, covered, active, gain, buildingCovered);
        steps++;
    }
    int ok = coverage_flags_ok(w, covered);
    free(covered); free(active); free(gain); free(buildingCovered);
    return ok;
}


static int split_insert(CovWork *w, LegCache *lc, Vec3 starts[MAX_DRONES],
                        Vec3 goals[MAX_DRONES], const int *list, int n,
                        int orderMode, unsigned *rng, Sol *out) {
    if (!sol_alloc(out)) return 0;
    int *ord = (int *)malloc(sizeof(int) * (size_t)(n > 0 ? n : 1));
    if (!ord) return 0;
    for (int i = 0; i < n; i++) ord[i] = list[i];
    if (orderMode == 0) {
        for (int i = 1; i < n; i++) {
            int key = ord[i], j = i - 1;
            while (j >= 0 && w->v[ord[j]].coverCount < w->v[key].coverCount) {
                ord[j + 1] = ord[j]; j--;
            }
            ord[j + 1] = key;
        }
    } else if (orderMode == 1) {
        for (int i = n - 1; i > 0; i--) {
            int j = (int)(rnd_u(rng) % (unsigned)(i + 1));
            int t = ord[i]; ord[i] = ord[j]; ord[j] = t;
        }
    } else {
        for (int i = 1; i < n; i++) {
            int key = ord[i], j = i - 1;
            double dk = INF_DBL;
            for (int k = 0; k < ND; k++)
                dk = fmin(dk, leg_val(lc, starts[k], w->v[key].p, 0));
            while (j >= 0) {
                double dj = INF_DBL;
                for (int k = 0; k < ND; k++)
                    dj = fmin(dj, leg_val(lc, starts[k], w->v[ord[j]].p, 0));
                if (dj <= dk) break;
                ord[j + 1] = ord[j]; j--;
            }
            ord[j + 1] = key;
        }
    }
    for (int i = 0; i < n; i++) {
        int vi = ord[i];
        Vec3 vp = w->v[vi].p;
        int bk = -1, bp = -1;
        double bd = INF_DBL;
        for (int k = 0; k < ND; k++) {
            for (int pos = 0; pos <= out->k[k]; pos++) {
                Vec3 prev = pos == 0 ? starts[k] : w->v[out->a[k][pos - 1]].p;
                Vec3 next = pos == out->k[k] ? goals[k] : w->v[out->a[k][pos]].p;
                double d = leg_val(lc, prev, vp, 0) + leg_val(lc, vp, next, 0) -
                           leg_val(lc, prev, next, 0);
                if (d < bd) { bd = d; bk = k; bp = pos; }
            }
        }
        if (bk < 0 || !sol_insert_at(out, bk, bp, vi)) { free(ord); return 0; }
    }
    free(ord);
    return 1;
}





static void local_searchN(CovWork *w, LegCache *lc, Vec3 starts[MAX_DRONES],
                          Vec3 goals[MAX_DRONES], Sol *s, double *cur, unsigned *rng,
                          unsigned char *cnt, int required) {
    Sol trial; sol_init(&trial);
    for (int iter = 0; iter < COV_LS_ITERS; iter++) {
        int improved = 0;
        
        for (int k = 0; k < ND && !improved; k++) {
            for (int i = 0; i < s->k[k]; i++) {
                if (!sol_copy(&trial, s)) break;
                sol_remove_at(&trial, k, i);
                if (!union_ok(w, &trial, cnt, required)) { sol_free(&trial); continue; }
                double t = sol_two_opt(lc, w, starts, goals, &trial, 0, 4);
                if (t + 1e-9 < *cur) {
                    sol_free(s); *s = trial; sol_init(&trial);
                    *cur = t; improved = 1; break;
                }
                sol_free(&trial);
            }
        }
        if (improved) continue;
        
        for (int r = 0; r < 60 && !improved; r++) {
            int from = (int)(rnd_u(rng) % ND);
            int to = (int)(rnd_u(rng) % ND);
            if (to == from) to = (to + 1) % ND;
            if (s->k[from] == 0) continue;
            int pos = (int)(rnd_u(rng) % (unsigned)s->k[from]);
            int vi = s->a[from][pos];
            if (!sol_copy(&trial, s)) break;
            sol_remove_at(&trial, from, pos);
            double bd = INF_DBL; int bp = -1;
            Vec3 vp = w->v[vi].p;
            for (int q = 0; q <= trial.k[to]; q++) {
                Vec3 prev = q == 0 ? starts[to] : w->v[trial.a[to][q - 1]].p;
                Vec3 next = q == trial.k[to] ? goals[to] : w->v[trial.a[to][q]].p;
                double d = leg_val(lc, prev, vp, 0) + leg_val(lc, vp, next, 0) -
                           leg_val(lc, prev, next, 0);
                if (d < bd) { bd = d; bp = q; }
            }
            if (bp < 0 || !sol_insert_at(&trial, to, bp, vi)) { sol_free(&trial); continue; }
            if (!union_ok(w, &trial, cnt, required)) { sol_free(&trial); continue; }
            double t = sol_two_opt(lc, w, starts, goals, &trial, 0, 5);
            if (t + 1e-9 < *cur) {
                sol_free(s); *s = trial; sol_init(&trial);
                *cur = t; improved = 1;
            } else sol_free(&trial);
        }
        if (improved) continue;
        
        for (int r = 0; r < 40 && !improved; r++) {
            int k0 = (int)(rnd_u(rng) % ND);
            int k1 = (int)(rnd_u(rng) % ND);
            if (k1 == k0) k1 = (k1 + 1) % ND;
            if (s->k[k0] == 0 || s->k[k1] == 0) continue;
            int i = (int)(rnd_u(rng) % (unsigned)s->k[k0]);
            int j = (int)(rnd_u(rng) % (unsigned)s->k[k1]);
            if (!sol_copy(&trial, s)) break;
            int t = trial.a[k0][i];
            trial.a[k0][i] = trial.a[k1][j];
            trial.a[k1][j] = t;
            if (!union_ok(w, &trial, cnt, required)) { sol_free(&trial); continue; }
            double tt = sol_two_opt(lc, w, starts, goals, &trial, 0, 5);
            if (tt + 1e-9 < *cur) {
                sol_free(s); *s = trial; sol_init(&trial);
                *cur = tt; improved = 1;
            } else sol_free(&trial);
        }
        if (improved) continue;
        
        for (int r = 0; r < COV_LS_REPLACE && !improved; r++) {
            int u = (int)(rnd_u(rng) % (unsigned)w->nv);
            if (sol_contains(s, u)) continue;
            int bk = -1, bp = -1, bov = -1;
            for (int k = 0; k < ND; k++)
                for (int i = 0; i < s->k[k]; i++) {
                    int ov = 0;
                    unsigned char *a = w->v[s->a[k][i]].cover, *b = w->v[u].cover;
                    for (int si = 0; si < w->ns; si++) if (a[si] && b[si]) ov++;
                    if (ov > bov) { bov = ov; bk = k; bp = i; }
                }
            if (bk < 0) break;
            if (!sol_copy(&trial, s)) break;
            trial.a[bk][bp] = u;
            if (!union_ok(w, &trial, cnt, required)) { sol_free(&trial); continue; }
            double t = sol_two_opt(lc, w, starts, goals, &trial, 0, 5);
            if (t + 1e-9 < *cur) {
                sol_free(s); *s = trial; sol_init(&trial);
                *cur = t; improved = 1;
            } else sol_free(&trial);
        }
        if (improved) continue;
        
        for (int r = 0; r < COV_LS_MERGE && !improved; r++) {
            int u = (int)(rnd_u(rng) % (unsigned)w->nv);
            if (sol_contains(s, u)) continue;
            int *hit = (int *)calloc((size_t)w->ns, sizeof(int));
            if (!hit) break;
            for (int k = 0; k < ND; k++)
                for (int i = 0; i < s->k[k]; i++) {
                    unsigned char *cv = w->v[s->a[k][i]].cover;
                    for (int si = 0; si < w->ns; si++) if (cv[si]) hit[si]++;
                }
            if (!sol_copy(&trial, s)) { free(hit); break; }
            for (int k = 0; k < ND; k++) {
                for (int i = trial.k[k] - 1; i >= 0; i--) {
                    unsigned char *cv = w->v[trial.a[k][i]].cover, *cu = w->v[u].cover;
                    int redundant = 1;
                    for (int si = 0; si < w->ns; si++) {
                        if (cv[si] && (hit[si] <= 1 || !cu[si])) { redundant = 0; break; }
                    }
                    if (redundant) sol_remove_at(&trial, k, i);
                }
            }
            free(hit);
            int host = 0;
            double hd = INF_DBL;
            for (int k = 0; k < ND; k++) {
                double d = leg_val(lc, starts[k], w->v[u].p, 0);
                if (d < hd) { hd = d; host = k; }
            }
            if (!sol_append(&trial, host, u)) { sol_free(&trial); continue; }
            if (!union_ok(w, &trial, cnt, required)) { sol_free(&trial); continue; }
            double t = sol_two_opt(lc, w, starts, goals, &trial, 0, 6);
            if (t + 1e-9 < *cur) {
                sol_free(s); *s = trial; sol_init(&trial);
                *cur = t; improved = 1;
            } else sol_free(&trial);
        }
        if (!improved) break;
    }
    sol_free(&trial);
}



/* Assemble once by the same rules for candidate validation, budget accounting and export. */
static int assemble_drone(LegCache *lc, const CovWork *w, Vec3 start, Vec3 goal,
                          const int *order, int n, Path *result, unsigned char **flags,
                          int *shotIdx, int *failedLeg) {
    int keys[COV_MAX_SHOTS + 2] = {0}, cap = 0, *smoothKeys = NULL;
    Path raw = {0}, smooth = {0};
    Vec3 prev = start;
    *failedLeg = 0;
    for (int i = 0; i <= n; i++) {
        Vec3 cur = i < n ? w->v[order[i]].p : goal;
        Path leg;
        if (!leg_path_copy(lc, prev, cur, &leg)) { *failedLeg = i + 1; goto done; }
        for (int j = i ? 1 : 0; j < leg.n; j++) {
            if (!path_append(&raw.p, &raw.n, &cap, leg.p[j])) { free(leg.p); goto done; }
        }
        free(leg.p);
        keys[i + 1] = raw.n - 1;
        prev = cur;
    }
    smooth = postprocess_coverage(lc->sc, &lc->sc->p, &raw, keys, n + 2, &smoothKeys);
    for (int attempt = 0; attempt < 2; attempt++) {
        Path *path = attempt ? &raw : &smooth;
        const int *indices = attempt ? keys : smoothKeys;
        if (!indices || !path->n) continue;
        unsigned char *shotFlags = calloc((size_t)path->n, 1);
        if (!shotFlags) goto done;
        int marked = 0;
        for (int i = 1; i <= n; i++) {
            if (indices[i] < 0 || indices[i] >= path->n || shotFlags[indices[i]]) break;
            shotFlags[indices[i]] = 1;
            marked++;
        }
        if (marked == n && path_is_valid_coverage(lc->sc, path, shotFlags)) {
            memcpy(shotIdx, indices + 1, sizeof(int) * (size_t)n);
            *result = *path;
            path->p = NULL;
            *flags = shotFlags;
            free(raw.p); free(smooth.p); free(smoothKeys);
            return 1;
        }
        free(shotFlags);
    }
done:
    free(raw.p); free(smooth.p); free(smoothKeys);
    return 0;
}

static double validated_seconds(LegCache *lc, const CovWork *w, Vec3 start, Vec3 goal,
                                const int *order, int n) {
    Path path = {0};
    unsigned char *flags = NULL;
    int idx[COV_MAX_SHOTS], failedLeg;
    if (!assemble_drone(lc, w, start, goal, order, n, &path, &flags, idx, &failedLeg)) return INF_DBL;
    double time = 0;
    for (int i = 0; i < n; i++) time += w->v[order[i]].shotT;
    for (int i = 1; i < path.n; i++) time += sc_travel_time(lc->sc, path.p[i-1], path.p[i]);
    free(flags); free(path.p);
    return time;
}

static int check_solution_paths(CovWork *w, LegCache *lc, Vec3 *starts, Vec3 *goals, const Sol *s) {
    for (int k = 0; k < ND; k++)
        if (validated_seconds(lc, w, starts[k], goals[k], s->a[k], s->k[k]) >= INF_DBL) return 0;
    return 1;
}

static void second_view_gains(const CovWork *w, const Sol *s, int candidateCount, double *gain) {
    const double angle = COV_MULTI_VIEW_ANGLE_DEG * M_PI / 180;
    const double threshold = cos(angle);
    memset(gain, 0, sizeof(*gain) * (size_t)candidateCount);
    for (int si = 0; si < w->ns; si++) {
        Vec3 rays[MAX_DRONES * COV_MAX_SHOTS];
        int n = 0;
        if (sample_has_multiple_views(w, s, si, threshold, cos(angle / 2), rays, &n)) continue;
        if (!n) continue;
        for (int j = w->cStart[si]; j < w->cStart[si + 1]; j++) {
            int vi = w->cList[j];
            if (vi >= candidateCount || !w->v[vi].cover[si]) continue;
            Vec3 ray = v_normalize(v_sub(w->v[vi].p, w->s[si].p));
            for (int r = 0; r < n; r++)
                if (v_dot(ray, rays[r]) <= threshold + 1e-12) { gain[vi]++; break; }
        }
    }
}

/* Only originally missing cells enter this objective. They do not change the
   original coverage denominator, the fixed shots or the flight constraints. */
typedef struct {
    int matches, tiles, camera, cells;
    Vec3 right, up;
    double support, partnerScore;
    DetailPartner partner;
} TrackSupport;

typedef struct {
    Sample *samples;
    float *weights, *detailPriority;
    const TrackSupport *tracks;
    int count, trackViews;
} InfillTargets;

/* Integrate projected pixel area over a 1 m square around the missing cell.
   Midpoint quadrature also discounts the part outside the photograph. */
static double target_pixel_gain(const Sample *cell, const View *view, Vec3 right, Vec3 up,
                                double focal, int width, int height) {
    const int divisions = 4;
    Vec3 ref = fabs(cell->n.z) > .98 ? v3(0,-1,0) : v3(0,0,1);
    Vec3 u = v_normalize(v_cross(cell->n, ref)), v = v_cross(cell->n, u);
    Vec3 offset = v_sub(cell->p, view->p);
    /* Perspective area Jacobian f² |offset · normal| / optical_depth³.
       The numerator is constant on this planar patch. */
    double numerator = focal * focal * fabs(v_dot(offset, cell->n));
    double sum = 0;
    for (int row = 0; row < divisions; row++) {
        for (int col = 0; col < divisions; col++) {
            Vec3 q = v_add(offset, v_add(v_mul(u, (col + .5) / divisions - .5),
                                         v_mul(v, (row + .5) / divisions - .5)));
            double depth = v_dot(q, view->aim);
            if (depth <= 1e-6) continue;
            double dx = focal * v_dot(q, right) / depth;
            double dy = focal * v_dot(q, up) / depth;
            double margin = 1 - fmax(fabs(dx) / (.5 * width), fabs(dy) / (.5 * height));
            if (margin < 0) continue;
            /* Full weight at the centre, one quarter at the frame boundary. */
            sum += numerator / (depth * depth * depth) * (.25 + .75 * margin);
        }
    }
    return sum / (divisions * divisions);
}

static int read_target_occupancy(InfillTargets *t, const char *columns) {
    double filled, total;
    char extra;
    int fields = sscanf(columns, "%lf %lf %c", &filled, &total, &extra);
    if (fields == EOF) return t->detailPriority == NULL;
    if (fields != 2 || !(total >= 1 && total <= 100 && filled >= 0 && filled <= total) ||
        total != floor(total) || filled != floor(filled)) return 0;
    if (!t->count) t->detailPriority = calloc(COV_MAX_SAMPLES,sizeof(*t->detailPriority));
    if (!t->detailPriority) return 0; /* Mixed six- and eight-column files are ambiguous. */
    double deficit = fmax(0.,1.-2.*filled/total);
    t->detailPriority[t->count] = (float)(total/100. * deficit * deficit);
    return 1;
}

static int prepare_infill_targets(InfillTargets *t, Scene *sc, const CovWork *w,
                                  const Sol *baseline, int candidates) {
    const Params *p = &sc->p;
    FILE *file = fopen(p->infillTargets, "r");
    if (!file) { perror(p->infillTargets); return 0; }
    t->samples = malloc(COV_MAX_SAMPLES * sizeof(*t->samples));
    char line[512];
    int valid = t->samples != NULL;
    while (valid && fgets(line, sizeof(line), file)) {
        Sample sample = {0};
        int end = 0;
        int fields = sscanf(line, "%lf %lf %lf %lf %lf %lf %n",
                            &sample.p.x, &sample.p.y, &sample.p.z,
                            &sample.n.x, &sample.n.y, &sample.n.z, &end);
        double norm = v_norm(sample.n);
        valid = fields == 6 && isfinite(v_norm(sample.p)) && isfinite(norm) &&
                norm > 1e-9 && t->count < COV_MAX_SAMPLES && read_target_occupancy(t,line+end);
        if (valid) {
            sample.n = v_mul(sample.n, 1.0 / norm);
            t->samples[t->count++] = sample;
        }
    }
    valid = valid && !ferror(file) && t->count > 0;
    fclose(file);
    if (!valid) { fprintf(stderr, "Invalid ENU infill targets (expected x y z nx ny nz [filled total] per row)\n"); return 0; }
    t->weights = calloc((size_t)t->count * (size_t)(w->nv ? w->nv : 1), sizeof(*t->weights));
    if (!t->weights) return 0;
    const double cosInc = cos(p->coverIncidenceDeg * M_PI / 180);
    for (int vi = 0; vi < w->nv; vi++) {
        const View *v = &w->v[vi];
        double fov = vi < candidates ? fmin(p->coverFovDeg,p->infillFov) : v->fixedFov;
        double halfFov = fov * M_PI / 360;
        double cosHalf = cos(halfFov), focal = .5 * p->infillHeight / tan(halfFov);
        double referencePixels = focal * focal / (p->coverShotDistMax * p->coverShotDistMax);
        int repeated = 0;
        for (int k = 0; vi < candidates && k < ND && !repeated; k++)
            for (int i = 0; i < baseline->k[k]; i++) {
                const View *old = &w->v[baseline->a[k][i]];
                if (v_dist(v->p, old->p) < 1e-4 && v_dot(v->aim, old->aim) > 1-1e-8) {
                    repeated = 1;
                    break;
                }
            }
        if (repeated) continue;
        /* Same roll convention as Aero's cameraToWorldEnu, including vertical shots. */
        Vec3 referenceUp = fabs(v->aim.z) > .98 ? v3(0,-1,0) : v3(0,0,1);
        Vec3 right = v_normalize(v_cross(v->aim, referenceUp)), up = v_cross(right, v->aim);
        for (int i = 0; i < t->count; i++) {
            const Sample *sample = &t->samples[i];
            Vec3 ray;
            double distance;
            if (!sees_sample(sc, p, v, sample, cosHalf, cosInc, &ray, &distance)) continue;
            double pixels = target_pixel_gain(
                sample, v, right, up, focal, p->infillWidth, p->infillHeight);
            t->weights[(size_t)i*w->nv+vi] = (float)(pixels / (pixels+referencePixels));
        }
    }
    return 1;
}

/* Apply a registration proxy to each NEW observation before stereo pairing.
   A camera must see both a target and distributed tracks from the same old image. */
static double track_support_score(int matches, unsigned mask, int *tiles) {
    *tiles = 0;
    while (mask) { *tiles += mask & 1u; mask >>= 1; }
    if (matches < 12 || *tiles < 3) return 0;
    return matches / (matches + 32.) * sqrt(*tiles / 16.);
}

#define TRACK_MAX_ANGLE_DEG 35.

/* A partial registration can reorder or omit fixed shots. Use a registered
   centre only if the 1 m correspondence is unambiguous in both directions. */
static void match_fixed_views(const Vec3 *centers, int ncam, const CovWork *w,
                              int firstFixed, int *fixed) {
    for (int i = 0; i < ncam; i++) {
        fixed[i] = -1;
        for (int v = firstFixed; v < w->nv; v++) {
            if (v_dist(centers[i],w->v[v].p) > 1.) continue;
            if (fixed[i] >= 0) { fixed[i] = -1; break; }
            fixed[i] = v;
        }
    }
    for (int i = 0; i < ncam; i++) {
        int v = fixed[i];
        if (v < 0) continue;
        for (int j = 0; j < ncam; j++)
            if (j != i && v_dist(centers[j],w->v[v].p) <= 1.) { fixed[i] = -1; break; }
    }
}

/* Positive only when both views have passed the optical/occlusion tests for
   this very cell, with useful stereo parallax and comparable image scales. */
static double detail_pair_quality(const InfillTargets *t, const CovWork *w, int cell,
                                  int candidate, int ref, double *cosAngle) {
    const float *row = t->weights+(size_t)cell*w->nv;
    if (row[candidate] <= 0 || row[ref] <= 0) return 0;
    Vec3 a = v_sub(w->v[candidate].p,t->samples[cell].p);
    Vec3 b = v_sub(w->v[ref].p,t->samples[cell].p);
    double da = v_norm(a), db = v_norm(b);
    if (db <= 0 || da < .5*db || da > 2.*db) return 0;
    double dot = clamp_d(v_dot(a,b)/(da*db),-1.,1.);
    if (dot > cos(COV_MULTI_VIEW_ANGLE_DEG*M_PI/180)+1e-12 ||
        dot < cos(TRACK_MAX_ANGLE_DEG*M_PI/180)-1e-12) return 0;
    *cosAngle = dot;
    return fmin(row[candidate],row[ref])*sqrt(fmax(0.,1.-dot*dot))*(1.+dot)*.5;
}

static void consider_detail_partner(TrackSupport *s, const InfillTargets *t, const CovWork *w,
                                    int candidate, int ref, int firstFixed, int matches,
                                    int tiles, double support) {
    DetailPartner pair = {.fixedRow=ref-firstFixed+1,.sharedTracks=matches,.tiles=tiles};
    double total = 0, strongest = 0;
    for (int i = 0; i < t->count; i++) {
        double dot;
        double gain = t->detailPriority[i]*detail_pair_quality(t,w,i,candidate,ref,&dot);
        if (gain <= 0) continue;
        pair.cells++;
        total += gain;
        if (gain > strongest) {
            strongest = gain;
            pair.target = t->samples[i].p;
            pair.angleDeg = acos(dot)*180/M_PI;
        }
    }
    if (total*support > s->partnerScore) {
        s->partnerScore = total*support;
        s->partner = pair;
    }
}

static int apply_track_support(InfillTargets *t, Scene *sc, const CovWork *w,
                               int candidates, TrackSupport *stats) {
    FILE *f = fopen(sc->p.infillTracks, "r");
    if (!f) { perror(sc->p.infillTracks); return 0; }
    int ncam = 0, npt = 0, nactive = 0, ok = 0;
    Vec3 centers[MAX_DRONES*COV_MAX_SHOTS];
    int *active = NULL, *counts = NULL;
    unsigned *masks = NULL;
    if (fscanf(f,"%d%d",&ncam,&npt) != 2 || ncam < 1 || ncam > MAX_DRONES*COV_MAX_SHOTS ||
        npt < 0 || npt > 100000) goto done;
    for (int i = 0; i < ncam; i++) {
        Vec3 *p = &centers[i];
        if (fscanf(f,"%lf%lf%lf",&p->x,&p->y,&p->z) != 3 || !isfinite(v_norm(*p))) goto done;
    }
    active = calloc((size_t)candidates+1,sizeof(*active));
    if (!active) goto done;
    for (int v = 0; v < candidates; v++) {
        for (int i = 0; i < t->count; i++)
            if (t->weights[(size_t)i*w->nv+v] > 0) stats[v].cells++;
        if (!stats[v].cells) continue;
        Vec3 aim = w->v[v].aim;
        stats[v].right = v_normalize(v_cross(aim,fabs(aim.z) > .98 ? v3(0,-1,0) : v3(0,0,1)));
        stats[v].up = v_cross(stats[v].right,aim);
        active[nactive++] = v;
    }
    size_t slots = (size_t)nactive*ncam+1;
    counts = calloc(slots,sizeof(*counts)); masks = calloc(slots,sizeof(*masks));
    if (!counts || !masks) goto done;
    const Params *p = &sc->p;
    const double ty = tan(fmin(p->coverFovDeg,p->infillFov)*M_PI/360);
    const double tx = ty*p->infillWidth/p->infillHeight;
    const double minDot = cos(TRACK_MAX_ANGLE_DEG*M_PI/180);
    for (int j = 0; j < npt; j++) {
        Vec3 pos, oldRay[MAX_DRONES*COV_MAX_SHOTS];
        int n, ids[MAX_DRONES*COV_MAX_SHOTS];
        double oldRange[MAX_DRONES*COV_MAX_SHOTS];
        if (fscanf(f,"%lf%lf%lf%d",&pos.x,&pos.y,&pos.z,&n) != 4 || !isfinite(v_norm(pos)) ||
            n < 3 || n > ncam) goto done;
        for (int i = 0; i < n; i++) {
            if (fscanf(f,"%d",&ids[i]) != 1 || ids[i] < 0 || ids[i] >= ncam ||
                (i && ids[i] <= ids[i-1])) goto done;
            Vec3 ray = v_sub(pos,centers[ids[i]]);
            oldRange[i] = v_norm(ray);
            oldRay[i] = v_normalize(ray);
        }
        for (int a = 0; a < nactive; a++) {
            int v = active[a]; const View *view = &w->v[v];
            Vec3 delta = v_sub(pos,view->p);
            double z = v_dot(delta,view->aim);
            if (z <= 0) continue;
            double x = v_dot(delta,stats[v].right)/(z*tx), y = v_dot(delta,stats[v].up)/(z*ty);
            if (fabs(x) >= .95 || fabs(y) >= .95) continue;
            double range = v_norm(delta);
            Vec3 ray = v_mul(delta,1./range);
            /* Sub-metre alignment error may put a real facade feature just inside its proxy. */
            if (range > p->coverMaxRange || ray_blocked(&sc->bvh,view->p,ray,range-.35)) continue;
            unsigned tile = 1u << ((int)((y+1)*2)*4+(int)((x+1)*2));
            for (int i = 0; i < n; i++) {
                if (range > 2*oldRange[i] || range < .5*oldRange[i] || v_dot(ray,oldRay[i]) < minDot) continue;
                size_t k = (size_t)a*ncam+ids[i];
                counts[k]++; masks[k] |= tile;
            }
        }
    }
    char extra;
    if (fscanf(f," %c",&extra) != EOF || ferror(f)) goto done;
    int fixed[MAX_DRONES*COV_MAX_SHOTS];
    int findPartners = t->detailPriority && p->infillMaxShots != 1;
    if (findPartners) match_fixed_views(centers,ncam,w,candidates,fixed);
    for (int a = 0; a < nactive; a++) {
        int v = active[a];
        for (int i = 0; i < ncam; i++) {
            size_t k = (size_t)a*ncam+i;
            int tiles;
            double s = track_support_score(counts[k], masks[k], &tiles);
            if (findPartners && s > 0 && fixed[i] >= 0)
                consider_detail_partner(&stats[v],t,w,v,fixed[i],candidates,counts[k],tiles,s);
            if (s > stats[v].support) {
                stats[v].support = s; stats[v].matches = counts[k];
                stats[v].tiles = tiles; stats[v].camera = i;
            }
        }
    }
    t->tracks = stats;
    t->trackViews = candidates;
    ok = 1;
done:
    free(active); free(masks); free(counts); fclose(f);
    if (!ok) fprintf(stderr,"Invalid stable-track input or insufficient memory\n");
    return ok;
}

/* Bounded lookahead: only combine cameras that share a specific missing cell.
   Fixed observations always participate, including cameras outside the shortlist. */
#define TARGET_DIRECTIONS 16
#define TARGET_ROUTE_TRIALS 48
/* Ignore improvements smaller than 1% of one normalized cell score. */
#define TARGET_MIN_GAIN .01
typedef struct { int view; Vec3 ray; double quality, anchor; } Observation;
typedef struct { int n; Observation views[TARGET_DIRECTIONS]; } TargetChoices;
typedef struct { int a, b; double gain, score; int complementary; } TargetAction;
typedef struct { int drone, pos; double cost; } Placement;
typedef struct { Placement moves[2]; int views[2], count; double score, times[MAX_DRONES]; } TargetMove;

static int quality_order(const void *a, const void *b) {
    const Observation *x = a, *y = b;
    if (x->quality != y->quality) return x->quality > y->quality ? -1 : 1;
    return x->view - y->view;
}

static double paired_quality(Observation a, Observation b) {
    double dot = clamp_d(v_dot(a.ray, b.ray), -1, 1);
    if (dot > cos(COV_MULTI_VIEW_ANGLE_DEG * M_PI / 180) + 1e-12) return 0;
    /* Parallax increases with sin(angle); widely opposed views are hard to match.
       A shared target links the two cameras; at least one needs an anchor to the old model. */
    return fmin(a.quality, b.quality) * sqrt(fmax(0, 1-dot*dot)) *
           ((1+dot)*.5) * fmax(a.anchor, b.anchor);
}

static double reference_overlap(const CovWork *w, int view, int candidates) {
    const View *v = &w->v[view];
    int visible[COV_MAX_SAMPLES], count = 0;
    for (int i = 0; i < w->ns; i++)
        if (v->cover[i]) visible[count++] = i;
    if (!count) return 0;
    double best = 0;
    for (int j = candidates; j < w->nv; j++) {
        const View *ref = &w->v[j];
        int denom = count > ref->coverCount ? count : ref->coverCount;
        int shared = 0;
        for (int i = 0; i < count; i++) shared += ref->cover[visible[i]] != 0;
        best = fmax(best, (double)shared / denom);
    }
    return sqrt(best);
}

static float target_quality(const InfillTargets *t, int stride, int cell, int view) {
    float geometric = t->weights[(size_t)cell*stride+view];
    return t->tracks && view < t->trackViews ? (float)(geometric*t->tracks[view].support) : geometric;
}

static Observation observation(const CovWork *w, const InfillTargets *t, int cell,
                               int view, const double *anchors) {
    return (Observation){view, v_normalize(v_sub(w->v[view].p,t->samples[cell].p)),
                         target_quality(t,w->nv,cell,view), anchors[view]};
}

static void shortlist_targets(TargetChoices *choices, const InfillTargets *t, const CovWork *w,
                              int candidates, const double *anchors, Observation *scratch) {
    const double sameDirection = cos(.5 * COV_MULTI_VIEW_ANGLE_DEG * M_PI / 180);
    for (int i = 0; i < t->count; i++) {
        int count = 0;
        for (int v = 0; v < candidates; v++)
            if (target_quality(t,w->nv,i,v) > 0)
                scratch[count++] = observation(w,t,i,v,anchors);
        qsort(scratch,(size_t)count,sizeof(*scratch),quality_order);
        TargetChoices *c = &choices[i];
        c->n = 0;
        for (int j = 0; j < count && c->n < TARGET_DIRECTIONS; j++) {
            int k = 0;
            while (k < c->n && v_dot(c->views[k].ray,scratch[j].ray) < sameDirection) k++;
            if (k == c->n) c->views[c->n++] = scratch[j];
        }
    }
}

/* Replace candidate observation weights with the stereo quality of one
   specific original photograph. The original columns retain their geometry. */
static void prepare_detail_pairs(InfillTargets *t, CovWork *w, int candidates) {
    for (int v = 0; v < candidates; v++) {
        DetailPartner pair = t->tracks[v].partner;
        if (!w->v[v].infill) w->v[v].partner = pair;
        for (int i = 0; i < t->count; i++) {
            double dot;
            double quality = pair.fixedRow ? detail_pair_quality(t,w,i,v,candidates+pair.fixedRow-1,&dot) : 0;
            t->weights[(size_t)i*w->nv+v] = (float)(t->detailPriority[i]*quality);
        }
    }
}

/* The measured deficit already includes the original photos. Deduct only
   coverage supplied by accepted additions, using the same direct-pair metric. */
static void detail_gains(const InfillTargets *t, int stride, int candidates,
                         const unsigned char *used, double *gain) {
    for (int i = 0; i < t->count; i++) {
        const float *row = t->weights+(size_t)i*stride;
        double current = 0;
        for (int v = 0; v < candidates; v++)
            if (used[v]) current = fmax(current,row[v]);
        for (int v = 0; v < candidates; v++)
            if (!used[v]) gain[v] += fmax(0.,row[v]-current);
    }
}

static int action_ids(const void *a, const void *b) {
    const TargetAction *x = a, *y = b;
    return x->a == y->a ? x->b-y->b : x->a-y->a;
}
static int action_score(const void *a, const void *b) {
    const TargetAction *x = a, *y = b;
    if (x->score != y->score) return x->score > y->score ? -1 : 1;
    return action_ids(a,b);
}

/* U(cell) = best supported pair. Combine marginal gains with a correction for
   jointly visible cells so neither double-counted pixels nor disjoint pairs win. */
static int target_actions(const InfillTargets *t, const TargetChoices *choices, const CovWork *w,
                          const Sol *s, const double *anchors, const unsigned char *used,
                          double *single, TargetAction *pairs, int allowPair, Observation *fixed) {
    int entries = 0;
    for (int i = 0; i < t->count; i++) {
        int nf = 0;
        double current = 0, next[TARGET_DIRECTIONS];
        for (int k = 0; k < ND; k++) for (int j = 0; j < s->k[k]; j++) {
            int v = s->a[k][j];
            if (!target_quality(t,w->nv,i,v)) continue;
            Observation f = observation(w,t,i,v,anchors);
            for (int h = 0; h < nf; h++) current = fmax(current,paired_quality(fixed[h],f));
            fixed[nf++] = f;
        }
        const TargetChoices *c = &choices[i];
        for (int j = 0; j < c->n; j++) {
            Observation a = c->views[j];
            if (used[a.view]) continue;
            next[j] = current;
            for (int h = 0; h < nf; h++) next[j] = fmax(next[j],paired_quality(a,fixed[h]));
            single[a.view] += next[j]-current;
            if (!allowPair) continue;
            for (int l = 0; l < j; l++) {
                Observation b = c->views[l];
                if (used[b.view]) continue;
                double joint = paired_quality(a,b);
                double separate = fmax(next[j], next[l]);
                double correction = (fmax(joint,separate)-next[j]) - (next[l]-current);
                if (correction == 0 && joint <= separate) continue;
                int lo = a.view < b.view ? a.view : b.view;
                int hi = a.view < b.view ? b.view : a.view;
                pairs[entries++] = (TargetAction){lo,hi,correction,0,joint > separate};
            }
        }
    }
    qsort(pairs,(size_t)entries,sizeof(*pairs),action_ids);
    int count = 0;
    for (int i = 0; i < entries;) {
        TargetAction p = pairs[i++];
        while (i < entries && !action_ids(&p,&pairs[i])) {
            p.gain += pairs[i].gain;
            p.complementary |= pairs[i++].complementary;
        }
        p.gain += single[p.a]+single[p.b];
        if (p.complementary && p.gain >= TARGET_MIN_GAIN) pairs[count++] = p;
    }
    return count;
}

static Placement target_placement(const CovWork *w, Scene *sc, const Sol *s, Vec3 start, Vec3 goal,
                                  int drone, int view) {
    Placement best = {drone,-1,INF_DBL};
    if (s->k[drone] >= COV_MAX_SHOTS) return best;
    Vec3 a = start, p = w->v[view].p;
    for (int i = 0; i <= s->k[drone]; i++) {
        Vec3 b = i == s->k[drone] ? goal : w->v[s->a[drone][i]].p;
        double delta = compute_leg_est(sc,a,p)+compute_leg_est(sc,p,b)-compute_leg_est(sc,a,b);
        double cost = w->v[view].shotT+fmax(0,delta);
        if (cost < best.cost) best = (Placement){drone,i,cost};
        a = b;
    }
    return best;
}

/* Validate the complete combined insertion. An intermediate route need not be feasible. */
static void try_target_action(TargetAction action, const CovWork *w, LegCache *lc, Sol *s,
                              Vec3 *starts, Vec3 *goals, const double *times, double remaining,
                              TargetMove *best) {
    int count = action.b < 0 ? 1 : 2;
    for (int order = 0; order < count; order++) {
        int a = order ? action.b : action.a, b = order ? action.a : action.b;
        for (int k = 0; k < ND; k++) {
            Placement first = target_placement(w,lc->sc,s,starts[k],goals[k],k,a);
            if (first.pos < 0) continue;
            sol_insert_at(s,k,first.pos,a);
            for (int j = 0; j < (count == 2 ? ND : 1); j++) {
                Placement second = {0};
                if (count == 2) {
                    second = target_placement(w,lc->sc,s,starts[j],goals[j],j,b);
                    if (second.pos < 0) continue;
                    sol_insert_at(s,j,second.pos,b);
                }
                double updated[MAX_DRONES];
                memcpy(updated,times,(size_t)ND*sizeof(*times));
                updated[k] = validated_seconds(lc,w,starts[k],goals[k],s->a[k],s->k[k]);
                double delta = updated[k]-times[k];
                if (count == 2 && j != k) {
                    updated[j] = validated_seconds(lc,w,starts[j],goals[j],s->a[j],s->k[j]);
                    delta += updated[j]-times[j];
                }
                double score = action.gain / fmax(.001,delta);
                if (updated[k] < INF_DBL && (count == 1 || updated[j] < INF_DBL) &&
                    delta <= remaining+1e-9 && score > best->score) {
                    *best = (TargetMove){.moves={first,second}, .views={a,b}, .count=count, .score=score};
                    memcpy(best->times,updated,(size_t)ND*sizeof(*times));
                }
                if (count == 2) sol_remove_at(s,j,second.pos);
            }
            sol_remove_at(s,k,first.pos);
        }
    }
}

static int targeted_infill(CovWork *w, LegCache *lc, Sol *s, Vec3 *starts, Vec3 *goals,
                           int candidates, CoverNResult *out) {
    const Params *p = &lc->sc->p;
    InfillTargets t = {0};
    TrackSupport *tracks = NULL;
    TargetChoices *choices = NULL;
    TargetAction *pairs = NULL, *singles = NULL;
    Observation *scratch = NULL;
    double *anchor = NULL, *cost = NULL, *gain = NULL;
    unsigned char *used = NULL;
    int ok = 0;
    if (!prepare_infill_targets(&t,lc->sc,w,s,candidates)) goto done;
    choices = calloc((size_t)t.count,sizeof(*choices));
    pairs = malloc((size_t)t.count*TARGET_DIRECTIONS*(TARGET_DIRECTIONS-1)/2*sizeof(*pairs));
    singles = malloc(((size_t)candidates+1)*sizeof(*singles));
    scratch = malloc(((size_t)w->nv+1)*sizeof(*scratch));
    anchor = calloc((size_t)w->nv+1,sizeof(*anchor));
    cost = calloc((size_t)candidates+1,sizeof(*cost));
    gain = calloc((size_t)candidates+1,sizeof(*gain));
    used = calloc((size_t)w->nv+1,1);
    if (!choices || !pairs || !singles || !scratch || !anchor || !cost || !gain || !used) goto done;
    if (p->infillTracks) {
        tracks = calloc((size_t)candidates+1,sizeof(*tracks));
        if (!tracks || !apply_track_support(&t,lc->sc,w,candidates,tracks)) goto done;
    }
    for (int v = 0; v < w->nv; v++) anchor[v] = !tracks && v < candidates ? reference_overlap(w,v,candidates) : 1;
    shortlist_targets(choices,&t,w,candidates,anchor,scratch);
    double times[MAX_DRONES],total = 0;
    for (int k = 0; k < ND; k++) {
        times[k] = validated_seconds(lc,w,starts[k],goals[k],s->a[k],s->k[k]);
        if (times[k] >= INF_DBL) goto done;
        total += times[k];
    }
    out->baselineSeconds = total;
    const double limit = total+p->infillSeconds;
    int overview = tracks && t.detailPriority && p->infillMaxShots != 1;
    while (total < limit && (!p->infillMaxShots || out->infillShots < p->infillMaxShots)) {
        memset(gain,0,(size_t)candidates*sizeof(*gain));
        int detail = tracks && t.detailPriority && !overview && p->infillMaxShots != 1;
        int allowPair = !p->infillMaxShots || p->infillMaxShots-out->infillShots >= 2;
        int np = 0, ns = 0;
        if (detail) detail_gains(&t,w->nv,candidates,used,gain);
        else np = target_actions(&t,choices,w,s,anchor,used,gain,pairs,allowPair,scratch);
        for (int v = 0; v < candidates; v++) {
            cost[v] = INF_DBL;
            if (used[v]) continue;
            for (int k = 0; k < ND; k++) {
                Placement placement = target_placement(w,lc->sc,s,starts[k],goals[k],k,v);
                cost[v] = fmin(cost[v],placement.cost);
            }
            if (gain[v] >= TARGET_MIN_GAIN && cost[v] < INF_DBL)
                singles[ns++] = (TargetAction){v,-1,gain[v],gain[v]/fmax(.001,cost[v]),0};
        }
        for (int j = 0; j < np; j++) pairs[j].score = pairs[j].gain/fmax(.001,cost[pairs[j].a]+cost[pairs[j].b]);
        qsort(singles,(size_t)ns,sizeof(*singles),action_score);
        qsort(pairs,(size_t)np,sizeof(*pairs),action_score);
        TargetMove best = {0}; /* Stopping has zero marginal utility. */
        for (int j = 0; j < ns && j < TARGET_ROUTE_TRIALS; j++)
            try_target_action(singles[j],w,lc,s,starts,goals,times,limit-total,&best);
        /* Reserve room for detail if a supported overview can be inserted alone. */
        if (!overview || !best.count)
            for (int j = 0; j < np && j < TARGET_ROUTE_TRIALS; j++)
                try_target_action(pairs[j],w,lc,s,starts,goals,times,limit-total,&best);
        if (!best.count) break;
        if (p->verbose && tracks && t.detailPriority)
            printf("  [infill] objective=%s validated_gain_per_second=%.6f\n",
                   overview || p->infillMaxShots == 1 ? "overview" : "detail",best.score);
        for (int j = 0; j < best.count; j++) {
            Placement m = best.moves[j]; int v = best.views[j];
            sol_insert_at(s,m.drone,m.pos,v);
            used[v] = 1; w->v[v].infill = 1;
            if (p->verbose && detail) {
                DetailPartner partner = w->v[v].partner;
                printf("  [detail] view=%d fixed_shot_row=%d shared_tracks=%d tiles=%d shared_gap_cells=%d\n",
                       v,partner.fixedRow,partner.sharedTracks,partner.tiles,partner.cells);
            } else if (p->verbose && tracks) printf("  [tracks] view=%d cells=%d reference_index=%d shared=%d tiles=%d score=%.5f\n",
                v,tracks[v].cells,tracks[v].camera,tracks[v].matches,tracks[v].tiles,tracks[v].support);
            if (p->verbose) printf("  [infill] action=%s member=%d/%d aircraft=%d view=%d ENU=(%.6f,%.6f,%.6f)\n",
                best.count == 2 ? "pair" : "single", j+1,best.count,m.drone+1,v,
                w->v[v].p.x,w->v[v].p.y,w->v[v].p.z);
        }
        total = 0;
        for (int k = 0; k < ND; k++) { times[k] = best.times[k]; total += times[k]; }
        out->infillShots += best.count;
        if (best.count == 2) out->infillPairs++;
        if (overview) {
            overview = 0;
            prepare_detail_pairs(&t,w,candidates);
        }
    }
    ok = 1;
done:
    free(tracks); free(t.weights); free(t.samples); free(t.detailPriority);
    free(choices); free(pairs); free(singles); free(scratch);
    free(anchor); free(cost); free(gain); free(used);
    return ok;
}

typedef struct { int view, drone, pos; double score; } InfillChoice;

static int by_infill_score(const void *a, const void *b) {
    const InfillChoice *x = a, *y = b;
    if (x->score != y->score) return x->score > y->score ? -1 : 1;
    if (x->view != y->view) return x->view - y->view;
    if (x->drone != y->drone) return x->drone - y->drone;
    return x->pos - y->pos;
}

/* A lower bound on physical flight seconds, including any detour needed to climb. */
static double flight_lower_bound(const Params *p, Vec3 a, Vec3 b) {
    double dz = fabs(a.z-b.z), xy = hypot(a.x-b.x,a.y-b.y);
    if (p->maxClimbAngle < 90 && dz > 0) {
        if (p->maxClimbAngle == 0) return INF_DBL;
        xy = fmax(xy, dz / tan(p->maxClimbAngle * M_PI / 180));
    }
    return fmax(xy / p->maxSpeed, dz / p->climbSpeed);
}

/* Keep the baseline order. Estimate insertions cheaply, then compare real validated
   flight + exposure seconds for the most promising feasible alternatives. */
static int add_infill(CovWork *w, LegCache *lc, Sol *s, Vec3 *starts, Vec3 *goals,
                      int candidateCount, CoverNResult *out) {
    const Params *p = &lc->sc->p;
    if (p->infillTargets) return targeted_infill(w,lc,s,starts,goals,candidateCount,out);
    double *gain = calloc((size_t)candidateCount + 1, sizeof(*gain));
    InfillChoice *choices = malloc(((size_t)candidateCount + 1) * sizeof(*choices));
    int ok = 0;
    if (!gain || !choices) goto done;
    double times[MAX_DRONES], total = 0;
    for (int k = 0; k < ND; k++) {
        times[k] = validated_seconds(lc,w,starts[k],goals[k],s->a[k],s->k[k]);
        if (times[k] >= INF_DBL) goto done;
        total += times[k];
    }
    out->baselineSeconds = total;
    const double limit = total + p->infillSeconds;
    while (total < limit && (!p->infillMaxShots || out->infillShots < p->infillMaxShots)) {
        second_view_gains(w, s, candidateCount, gain);
        double lower[MAX_DRONES] = {0};
        for (int k = 0; k < ND; k++) {
            Vec3 a = starts[k];
            for (int i = 0; i <= s->k[k]; i++) {
                Vec3 b = i < s->k[k] ? w->v[s->a[k][i]].p : goals[k];
                lower[k] += flight_lower_bound(p,a,b);
                if (i < s->k[k]) lower[k] += w->v[s->a[k][i]].shotT;
                a = b;
            }
        }
        int count = 0;
        for (int v = 0; v < candidateCount; v++) {
            if (!gain[v] || sol_contains(s,v)) continue;
            InfillChoice best = {.view = v};
            const View *view = &w->v[v];
            for (int k = 0; k < ND; k++) {
                if (s->k[k] == COV_MAX_SHOTS) continue;
                Vec3 a = starts[k];
                for (int i = 0; i <= s->k[k]; i++) {
                    Vec3 b = i < s->k[k] ? w->v[s->a[k][i]].p : goals[k];
                    double lb = lower[k] + flight_lower_bound(p,a,view->p) + flight_lower_bound(p,view->p,b)
                                - flight_lower_bound(p,a,b) + view->shotT;
                    if (total - times[k] + lb <= limit + 1e-9) {
                        double delta = compute_leg_est(lc->sc,a,view->p) + compute_leg_est(lc->sc,view->p,b)
                                       - compute_leg_est(lc->sc,a,b);
                        double score = gain[v] / fmax(0.001, view->shotT + fmax(0,delta));
                        if (score > best.score) best = (InfillChoice){v,k,i,score};
                    }
                    a = b;
                }
            }
            if (best.score > 0) choices[count++] = best;
        }
        qsort(choices, (size_t)count, sizeof(*choices), by_infill_score);
        InfillChoice winner = {0};
        double winnerSeconds = 0;
        int feasible = 0;
        for (int i = 0; i < count && feasible < 16; i++) {
            InfillChoice t = choices[i];
            sol_insert_at(s,t.drone,t.pos,t.view);
            double time = validated_seconds(lc,w,starts[t.drone],goals[t.drone],s->a[t.drone],s->k[t.drone]);
            sol_remove_at(s,t.drone,t.pos);
            if (time >= INF_DBL || total + time - times[t.drone] > limit + 1e-9) continue;
            feasible++;
            t.score = gain[t.view] / fmax(0.001, time - times[t.drone]);
            if (t.score > winner.score) { winner = t; winnerSeconds = time; }
        }
        if (!winner.score) break;
        sol_insert_at(s,winner.drone,winner.pos,winner.view);
        total += winnerSeconds - times[winner.drone];
        times[winner.drone] = winnerSeconds;
        w->v[winner.view].infill = 1;
        out->infillShots++;
    }
    ok = 1;
done:
    free(gain); free(choices);
    return ok;
}

/* Each row is aircraft, camera XYZ, look-at XYZ and vertical field of view (world ENU). */
static int load_fixed_shots(const char *filename, Scene *sc, Params *p, CovWork *w, Sol *order) {
    FILE *file = fopen(filename, "r");
    if (!file) { fprintf(stderr, "无法读取固定拍摄点文件\n"); return 0; }
    int ok = 0;
    char row[512];
    View *views = realloc(w->v, sizeof(*views) * (size_t)(w->nv + ND * COV_MAX_SHOTS));
    if (!views) goto done;
    w->v = views;
    if (!sol_alloc(order)) goto done;
    while (fgets(row, sizeof(row), file)) {
        double aircraft, fov;
        Vec3 position, target;
        char extra;
        if (sscanf(row, "%lf %lf %lf %lf %lf %lf %lf %lf %c", &aircraft,
                   &position.x, &position.y, &position.z, &target.x, &target.y, &target.z, &fov, &extra) != 8 ||
            !isfinite(aircraft) || aircraft < 1 || aircraft > ND || floor(aircraft) != aircraft ||
            !isfinite(fov) || fov < 10 || fov > 120 || !isfinite(v_norm(position)) ||
            !isfinite(v_norm(target))) { fprintf(stderr, "固定拍摄点文件格式无效\n"); goto done; }
        int drone = (int)aircraft - 1, shot = order->k[drone] + 1;
        if (shot > COV_MAX_SHOTS) { fprintf(stderr, "%d 号机固定拍摄点超过 %d 个\n", drone+1, COV_MAX_SHOTS); goto done; }
        if (!sc_point_free(sc, position)) {
            const char *reason;
            if (position.x < sc->bounds[0] || position.x > sc->bounds[3] ||
                position.y < sc->bounds[1] || position.y > sc->bounds[4] ||
                position.z < sc->bounds[2] || position.z > sc->bounds[5]) reason = "超出规划域";
            else if (mesh_is_inside(&sc->bvh, position)) reason = "位于建筑内部，净空不足";
            else if (position.z < sc->minV) reason = "距地面净空不足";
            else if (position.z > sc->bounds[5] - 2 * sc->p.res ||
                     (sc->p.maxCeil > 0 && position.z > sc->p.maxCeil)) reason = "超过可规划高度";
            else reason = "距建筑表面净空不足";
            fprintf(stderr, "%d 号机第 %d 个拍摄点%s\n", drone+1, shot, reason);
            goto done;
        }
        double dist = v_dist(position, target);
        if (dist < 1e-6 || !isfinite(dist)) {
            fprintf(stderr, "%d 号机第 %d 个拍摄点镜头目标无效\n", drone+1, shot); goto done;
        }
        Vec3 aim = v_mul(v_sub(target, position), 1.0 / dist);
        if (fabs(asin(clamp_d(aim.z, -1, 1))) * 180 / M_PI > p->coverPitchLimitDeg + 1e-5) {
            fprintf(stderr, "%d 号机第 %d 个拍摄点镜头俯仰超限\n", drone+1, shot); goto done;
        }
        p->infillFov = fmin(p->infillFov, fov);
        int index = w->nv++;
        View *v = &w->v[index];
        *v = (View){ .p = position, .aim = aim, .dist = dist, .fixedFov = fov, .shotT = p->coverShotBase + p->coverShotRate * dist };
        if (!measure_view(sc, p, w, v, fov) || !sol_append(order, drone, index)) goto done;
    }
    ok = !ferror(file);
done:
    fclose(file);
    return ok;
}

static int run_coverageN(Scene *sc, Params *p, Planner *pl,
                         Vec3 starts[MAX_DRONES], Vec3 goals[MAX_DRONES],
                         Path paths[MAX_DRONES], CoverNResult *out, const char *fixedFile) {
    memset(out, 0, sizeof(*out));
    out->enabled = 1;
    for (int k = 0; k < ND; k++) { paths[k].p = NULL; paths[k].n = 0; }

    CovWork w; memset(&w, 0, sizeof(w));
    LegCache lc; memset(&lc, 0, sizeof(lc));
    TopSol top[COVN_TOP_ORDER]; memset(top, 0, sizeof(top));
    Sol best; sol_init(&best);
    unsigned char *cnt = NULL, *isShot[MAX_DRONES];
    for (int k = 0; k < ND; k++) isShot[k] = NULL;
    int *hitCnt = NULL;
    int *globalList = NULL;
    unsigned baseSeed = p->coverSeed ? p->coverSeed : 1u;
    unsigned rng = baseSeed;
    double stageT0 = (double)clock() / CLOCKS_PER_SEC;
    int ok = 0;

    lc.sc = sc; lc.pl = pl; lc.exactBudget = -1;
    if (!map_init(&lc.map)) goto cleanup;
    if (!build_samples(sc, p, &w)) {
        fprintf(stderr, "覆盖规划：外表面采样失败（检查 OBJ 是否为有效封闭三角网格）\n");
        goto cleanup;
    }
    if (!build_views(sc, p, &w) || (!fixedFile && w.nv == 0)) {
        fprintf(stderr, "覆盖规划：没有可用的拍照视点（检查 camera-pitch-limit / fov / clearance / "
                        "max-ceil / padding / shot-dist-max）\n");
        goto cleanup;
    }
    int candidateCount = w.nv;
    if (fixedFile && !load_fixed_shots(fixedFile, sc, p, &w, &best)) goto cleanup;
    if (!build_cover_index(&w)) goto cleanup;
    /* Preserve the original effective-sample denominator. For a mixed fleet only
       score new rays inside every participating camera's field of view. */
    if (fixedFile && p->infillSeconds > 0 && p->infillFov < p->coverFovDeg) {
        double minDot = cos(p->infillFov * M_PI / 360.0);
        for (int i = 0; i < candidateCount; i++) {
            View *v = &w.v[i];
            for (int j = 0; j < w.ns; j++) {
                if (v->cover[j] && v_dot(v_normalize(v_sub(w.s[j].p, v->p)), v->aim) < minDot) {
                    v->cover[j] = 0;
                    v->coverCount--;
                }
            }
        }
    }
    if (p->verbose)
        printf("  [nuav] 表面采样 %d 点 (step=%.2fm)，有效 %d 点，候选视点 %d 个，忽略难覆盖 %d 点\n",
               w.ns, w.step, w.effective, w.nv, w.unreachable);
    
    for (int building = 0; building < w.buildingCount; building++) {
        if (!fixedFile && w.buildingEffective[building] == 0) {
            fprintf(stderr,
                    "覆盖规划：建筑 \"%s\" 没有任何满足相机俯仰、视场、净空、视线与量程约束的采样点；"
                    "未写出路径。\n",
                    sc->mesh.buildingNames[building]);
            goto cleanup;
        }
    }

    cnt = (unsigned char *)malloc((size_t)w.ns);
    if (!cnt) goto cleanup;
    if (fixedFile) goto assemble_paths;
    globalList = (int *)malloc(sizeof(int) * ND * COV_MAX_SHOTS);
    if (!globalList) goto cleanup;

    


    static const double lambdas[6] = { 0.0, 0.25, 0.60, 1.20, 2.00, 0.85 };
    int solutions = 0;
    int restarts;              
    restarts = p->coverRestarts;
    if (restarts == 0) restarts = 2;   
    if (restarts < 1 || restarts > COV_MAX_RESTARTS) restarts = 2;
    p->coverRestarts = restarts;       
    for (int restart = 0; restart < restarts; restart++) {
        rng = baseSeed + (unsigned)restart * 0x9E3779B9u;
        
        for (int g = 0; g < 6; g++) {
            Sol s; sol_init(&s);
            if (!greedy_joint(&w, &lc, starts, goals, lambdas[g], g >= 3,
                              g == 1 || g == 4, &rng, &s)) { sol_free(&s); continue; }
            double t = sol_two_opt(&lc, &w, starts, goals, &s, 0, 20);
            if (isfinite(t) && t < INF_DBL) {
                local_searchN(&w, &lc, starts, goals, &s, &t, &rng, cnt, w.required);
                top_offerN(top, COVN_TOP_ORDER, &s, t, &w, cnt, w.required);
                solutions++;
            }
            sol_free(&s);
        }
        
        for (int mode = 0; mode < 3; mode++) {
            int n = 0;
            if (!global_set_cover(&w, &lc, mode == 2 ? 0.4 : 0.0, mode == 1, &rng,
                                  globalList, &n)) continue;
            Sol s; sol_init(&s);
            if (!split_insert(&w, &lc, starts, goals, globalList, n, mode, &rng, &s)) {
                sol_free(&s); continue;
            }
            double t = sol_two_opt(&lc, &w, starts, goals, &s, 0, 20);
            if (isfinite(t) && t < INF_DBL) {
                local_searchN(&w, &lc, starts, goals, &s, &t, &rng, cnt, w.required);
                top_offerN(top, COVN_TOP_ORDER, &s, t, &w, cnt, w.required);
                solutions++;
            }
            sol_free(&s);
        }
        
        {
            int n = 0;
            if (global_set_cover(&w, &lc, 0.0, 0, &rng, globalList, &n)) {
                for (int host = 0; host < ND; host++) {
                    Sol s; sol_init(&s);
                    if (!sol_alloc(&s)) { sol_free(&s); continue; }
                    for (int i = 0; i < n; i++) sol_append(&s, host, globalList[i]);
                    double t = sol_time(&lc, &w, starts, goals, &s, 0);
                    if (isfinite(t) && t < INF_DBL) {
                        local_searchN(&w, &lc, starts, goals, &s, &t, &rng, cnt, w.required);
                        top_offerN(top, COVN_TOP_ORDER, &s, t, &w, cnt, w.required);
                        solutions++;
                    }
                    sol_free(&s);
                }
            }
        }
    }
    if (solutions == 0) {
        fprintf(stderr, "覆盖规划：贪心阶段无法构造满足联合 100%% 覆盖的视点集合，未写出路径\n");
        goto cleanup;
    }
    if (p->verbose) {
        int minShots = INT_MAX;
        for (int i = 0; i < COVN_TOP_ORDER; i++)
            if (top[i].s.a[0]) {
                int tot = 0;
                for (int k = 0; k < ND; k++) tot += top[i].s.k[k];
                if (tot < minShots) minShots = tot;
            }
        printf("  [nuav] 组合搜索完成：%d 轮 seed / %d 个可行解，"
               "总拍照次数最少 %d（耗时 %.2fs）\n",
               restarts, solutions, minShots == INT_MAX ? -1 : minShots,
               (double)clock() / CLOCKS_PER_SEC - stageT0);
    }

    





    int rank[COVN_TOP_ORDER];
    for (int i = 0; i < COVN_TOP_ORDER; i++) rank[i] = i;
    for (int a = 0; a < COVN_TOP_ORDER; a++)
        for (int c = a + 1; c < COVN_TOP_ORDER; c++) {
            double ea = top[rank[a]].s.a[0] ? top[rank[a]].est : INF_DBL;
            double ec = top[rank[c]].s.a[0] ? top[rank[c]].est : INF_DBL;
            if (ec < ea) { int t = rank[a]; rank[a] = rank[c]; rank[c] = t; }
        }
    double bestExact = INF_DBL;
    int evaluated;             
    evaluated = 0;
    int refineTop;             
    refineTop = p->coverRefineTop;
    if (refineTop == 0) {
        

        int heavy = (w.ns >= 1500 || sc->totalCells > 500000L);
        refineTop = heavy ? 4 : COVN_TOP_ORDER;
    }
    if (refineTop < 1 || refineTop > COVN_TOP_ORDER) refineTop = COVN_TOP_ORDER;
    p->coverRefineTop = refineTop;     
    for (int r = 0; r < COVN_TOP_ORDER; r++) {
        
        if (evaluated >= refineTop && bestExact < INF_DBL) break;
        TopSol *ts = &top[rank[r]];
        if (!ts->s.a[0]) continue;
        Sol s; sol_init(&s);
        if (!sol_copy(&s, &ts->s)) { sol_free(&s); continue; }
        evaluated++;
        lc.exactBudget = -1;
        double e = sol_time(&lc, &w, starts, goals, &s, 1);
        if (!isfinite(e) || e >= INF_DBL) {
            sol_two_opt(&lc, &w, starts, goals, &s, 0, 8);
            e = sol_time(&lc, &w, starts, goals, &s, 1);
        }
        if (isfinite(e) && e < INF_DBL && union_ok(&w, &s, cnt, w.required) &&
            check_solution_paths(&w, &lc, starts, goals, &s) &&
            (bestExact == INF_DBL || e < bestExact)) {
            sol_free(&best);
            best = s; sol_init(&s);
            bestExact = e;
        }
        sol_free(&s);
    }
    if (!best.a[0]) {
        fprintf(stderr, "覆盖规划：所有候选解都无法拼出通过净空/高度/爬升角/转弯半径校验的路径，"
                        "未写出路径。\n  可尝试：增大 --res / 减小 --clearance / --turn-radius 0，"
                        "或放宽 --max-ceil、增大 --padding。\n");
        goto cleanup;
    }
    if (!union_ok(&w, &best, cnt, w.required)) {
        fprintf(stderr, "覆盖规划：最终视点集合未达到联合覆盖率要求，拒绝写出路径\n");
        goto cleanup;
    }
    if (p->verbose) {
        printf("  [nuav] 真实 A* 逐段连接完成：");
        for (int k = 0; k < ND; k++)
            printf("%d号 %d 段%s", k + 1, best.k[k] + 1,
                   k + 1 < ND ? " / " : "");
        printf("，加权规划成本 %.2fs（累计 %.2fs）\n", bestExact,
               (double)clock() / CLOCKS_PER_SEC - stageT0);
    }

    
assemble_paths:
    if (p->infillSeconds > 0 && union_ok(&w, &best, cnt, w.required) &&
        !add_infill(&w, &lc, &best, starts, goals, candidateCount, out)) goto cleanup;
    for (int drone = 0; drone < ND; drone++) {
        int shotIdx[COV_MAX_SHOTS], failedLeg;
        if (!assemble_drone(&lc, &w, starts[drone], goals[drone], best.a[drone], best.k[drone],
                            &paths[drone], &isShot[drone], shotIdx, &failedLeg)) {
            if (failedLeg) fprintf(stderr, "覆盖规划：%d 号机第 %d 段路径重建失败，未写出路径\n", drone + 1, failedLeg);
            else fprintf(stderr, "覆盖规划：%d 号机路径未通过净空/高度/爬升角/转弯半径校验，未写出路径\n", drone + 1);
            goto cleanup;
        }
        DroneResult *dr = &out->d[drone];
        dr->start = starts[drone]; dr->goal = goals[drone];
        dr->shotCount = best.k[drone];
        int sz = dr->shotCount > 0 ? dr->shotCount : 1;
        dr->infill = calloc((size_t)sz, 1);
        dr->partners = calloc((size_t)sz,sizeof(*dr->partners));
        dr->shotPos = (Vec3 *)malloc(sizeof(Vec3) * (size_t)sz);
        dr->shotAim = (Vec3 *)malloc(sizeof(Vec3) * (size_t)sz);
        dr->shotDist = (double *)malloc(sizeof(double) * (size_t)sz);
        dr->shotTime = (double *)malloc(sizeof(double) * (size_t)sz);
        dr->shotCoverCount = (int *)malloc(sizeof(int) * (size_t)sz);
        dr->shotUnique = (int *)malloc(sizeof(int) * (size_t)sz);
        dr->shotIdxInPath = (int *)malloc(sizeof(int) * (size_t)sz);
        dr->shotBuildingCoverage = (ShotBuildingCoverage **)calloc(
            (size_t)sz, sizeof(ShotBuildingCoverage *));
        dr->shotBuildingCount = (int *)calloc((size_t)sz, sizeof(int));
        dr->isShot = isShot[drone];
        isShot[drone] = NULL;
        if (!dr->partners || !dr->infill || !dr->shotPos || !dr->shotAim || !dr->shotDist || !dr->shotTime ||
            !dr->shotCoverCount || !dr->shotUnique || !dr->shotIdxInPath ||
            !dr->shotBuildingCoverage || !dr->shotBuildingCount) goto cleanup;
        for (int i = 0; i < dr->shotCount; i++) {
            View *v = &w.v[best.a[drone][i]];
            dr->shotPos[i] = v->p; dr->shotAim[i] = v->aim;
            dr->shotDist[i] = v->dist; dr->shotTime[i] = v->shotT;
            dr->shotCoverCount[i] = v->coverCount;
            dr->shotIdxInPath[i] = shotIdx[i];
            dr->infill[i] = v->infill;
            dr->partners[i] = v->partner;
            dr->shotTimeSum += v->shotT;
        }
    }

    
    {
        
        for (int k = 0; k < ND; k++) {
            int marked = 0;
            for (int i = 0; i < paths[k].n; i++)
                if (out->d[k].isShot && out->d[k].isShot[i]) marked++;
            if (marked != out->d[k].shotCount || !paths[k].p || paths[k].n < 1) {
                fprintf(stderr,
                        "覆盖规划：%d 号机最终路径的拍照航点数（%d）与方案（%d）不一致，拒绝写出路径\n",
                        k + 1, marked, out->d[k].shotCount);
                goto cleanup;
            }
        }
        int droneCovered[MAX_DRONES], overlap = 0;
        int uni = union_stats(&w, &best, cnt, droneCovered, &overlap);
        out->targetMet = coverage_flags_ok(&w, cnt);
        out->fixedShots = fixedFile != NULL;
        if (!fixedFile && !out->targetMet) {
            fprintf(stderr,
                    "覆盖规划：最终解未使每栋建筑分别达到要求的有效覆盖率，拒绝写出路径\n");
            goto cleanup;
        }
        out->sampleCount = w.ns;
        out->effectiveSampleCount = w.effective;
        out->effectiveCoveredSamples = 0;
        const double angle = COV_MULTI_VIEW_ANGLE_DEG * M_PI / 180.0;
        const double cosAngle = cos(angle), cosHalfAngle = cos(angle / 2);
        Vec3 sampleRays[MAX_DRONES * COV_MAX_SHOTS];
        out->multiViewCovered = 0;
        for (int si = 0; si < w.ns; si++) {
            if (w.cCount[si] > 0 && cnt[si]) out->effectiveCoveredSamples++;
            if (cnt[si] && sample_has_multiple_views(&w, &best, si, cosAngle, cosHalfAngle, sampleRays, NULL))
                out->multiViewCovered++;
        }
        out->unionCovered = uni;
        out->required = w.required;
        out->unreachable = w.unreachable;
        out->overlap = overlap;
        out->ratio = w.ns > 0 ? (double)uni / w.ns : 0.0;
        out->effectiveRatio = w.effective > 0
            ? (double)out->effectiveCoveredSamples / w.effective : 0.0;
        for (int k = 0; k < ND; k++) {
            out->droneCovered[k] = droneCovered[k];
            out->d[k].coveredSamples = droneCovered[k];
        }
        out->buildingCount = w.buildingCount;
        out->buildings = (BuildingCoverage *)calloc(
            (size_t)out->buildingCount, sizeof(BuildingCoverage));
        if (!out->buildings) goto cleanup;
        for (int building = 0; building < w.buildingCount; building++) {
            BuildingCoverage *bc = &out->buildings[building];
            size_t len = strlen(sc->mesh.buildingNames[building]);
            bc->name = (char *)malloc(len + 1);
            if (!bc->name) goto cleanup;
            memcpy(bc->name, sc->mesh.buildingNames[building], len + 1);
            bc->sampleCount = w.buildingSamples[building];
            bc->effectiveSampleCount = w.buildingEffective[building];
            bc->requiredSamples = w.buildingRequired[building];
            bc->unreachableSamples =
                bc->sampleCount - bc->effectiveSampleCount;
        }
        for (int si = 0; si < w.ns; si++) {
            BuildingCoverage *bc = &out->buildings[w.s[si].building];
            if (cnt[si]) {
                bc->coveredSamples++;
                if (w.cCount[si] > 0) bc->effectiveCoveredSamples++;
            }
        }
        for (int drone = 0; drone < ND; drone++) {
            DroneResult *dr = &out->d[drone];
            for (int i = 0; i < dr->shotCount; i++) {
                View *v = &w.v[best.a[drone][i]];
                int n = 0;
                for (int building = 0; building < w.buildingCount; building++) {
                    int count = 0;
                    for (int si = 0; si < w.ns; si++)
                        if (w.s[si].building == building && v->cover[si]) count++;
                    if (count > 0) n++;
                }
                dr->shotBuildingCoverage[i] = (ShotBuildingCoverage *)malloc(
                    sizeof(ShotBuildingCoverage) * (size_t)n);
                if (n && !dr->shotBuildingCoverage[i]) goto cleanup;
                for (int building = 0; building < w.buildingCount; building++) {
                    int count = 0;
                    for (int si = 0; si < w.ns; si++)
                        if (w.s[si].building == building && v->cover[si]) count++;
                    if (count > 0) {
                        int j = dr->shotBuildingCount[i]++;
                        dr->shotBuildingCoverage[i][j].buildingId = building + 1;
                        dr->shotBuildingCoverage[i][j].sampleCount = count;
                    }
                }
            }
        }
        
        hitCnt = (int *)calloc((size_t)w.ns, sizeof(int));
        if (!hitCnt) goto cleanup;
        for (int k = 0; k < ND; k++)
            for (int i = 0; i < best.k[k]; i++) {
                unsigned char *cv = w.v[best.a[k][i]].cover;
                for (int si = 0; si < w.ns; si++) if (cv[si]) hitCnt[si]++;
            }
        for (int k = 0; k < ND; k++)
            for (int i = 0; i < out->d[k].shotCount; i++) {
                unsigned char *cv = w.v[best.a[k][i]].cover;
                int u = 0;
                for (int si = 0; si < w.ns; si++) if (cv[si] && hitCnt[si] == 1) u++;
                out->d[k].shotUnique[i] = u;
            }
    }
    out->fovDeg = p->coverFovDeg;
    out->pitchLimitDeg = p->coverPitchLimitDeg;
    out->maxRange = p->coverMaxRange;
    out->sampleStep = w.step;
    out->incidenceDeg = p->coverIncidenceDeg;
    out->shotBase = p->coverShotBase;
    out->shotRate = p->coverShotRate;
    out->shotDistMin = p->coverShotDistMin;
    out->shotDistMax = p->coverShotDistMax;

    for (int k = 0; k < ND; k++) {
        DroneResult *dr = &out->d[k];
        dr->waypointCount = paths[k].n;
        for (int i = 1; i < paths[k].n; i++) {
            dr->length += v_dist(paths[k].p[i - 1], paths[k].p[i]);
            dr->flightTime += sc_travel_time(sc, paths[k].p[i - 1], paths[k].p[i]);
        }
        dr->totalTime = dr->flightTime + dr->shotTimeSum;
        if (!isfinite(dr->flightTime) || !isfinite(dr->totalTime)) goto cleanup;
        out->flightTimeSum += dr->flightTime;
        out->shotTimeSum += dr->shotTimeSum;
    }
    out->totalTimeSum = out->flightTimeSum + out->shotTimeSum;  
    out->makespan = 0;
    for (int k = 0; k < ND; k++)
        out->makespan = fmax(out->makespan, out->d[k].totalTime); 
    ok = 1;

cleanup:
    if (!ok) {
        coverage_resultN_free(out);
        out->enabled = 1;
        for (int k = 0; k < ND; k++) {
            free(paths[k].p); paths[k].p = NULL; paths[k].n = 0;
        }
    }
    for (int i = 0; i < COVN_TOP_ORDER; i++) sol_free(&top[i].s);
    cov_work_free(&w);
    leg_cache_free(&lc);
    sol_free(&best);
    free(cnt); free(globalList);
    free(hitCnt);
    for (int k = 0; k < ND; k++) free(isShot[k]);
    return ok;
}




static void json_write_string(FILE *f, const char *s) {
    fputc('"', f);
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        if (*p == '"' || *p == '\\') {
            fputc('\\', f);
            fputc(*p, f);
        } else if (*p < 0x20) {
            fprintf(f, "\\u%04x", (unsigned)*p);
        } else {
            fputc(*p, f);
        }
    }
    fputc('"', f);
}

static int write_outputN(Params *p, Vec3 starts[MAX_DRONES], Vec3 goals[MAX_DRONES],
                         Path paths[MAX_DRONES], double planMs, const CoverNResult *cov) {
    FILE *f = fopen(p->output, "w");
    if (!f) { fprintf(stderr, "写出失败: %s\n", p->output); return 0; }
    fprintf(f, "{\n  \"format\": \"drone-coverage-path-nuav/v2\",\n");
    fprintf(f, "  \"fixedShots\": %s,\n", cov->fixedShots ? "true" : "false");
    if (p->infillSeconds > 0 && cov->targetMet) {
        fprintf(f, "  \"infill\": {\"budget_s\": %.6f, \"baseline_s\": %.6f, \"added_s\": %.6f, \"shots\": %d",
                p->infillSeconds, cov->baselineSeconds, cov->totalTimeSum - cov->baselineSeconds, cov->infillShots);
        if (p->infillTargets) fprintf(f, ", \"pairActions\": %d", cov->infillPairs);
        fprintf(f,"},\n");
    }
    fprintf(f, "  \"droneCount\": %d,\n", ND);
    fprintf(f, "  \"timeObjective\": \"sum\",\n");
    fprintf(f, "  \"planningTimeObjective\": \"weighted_flight_plus_shot_time\",\n");
    fprintf(f, "  \"flightTimeReporting\": \"unweighted_physical_time\",\n");
    fprintf(f, "  \"starts\": [");
    for (int k = 0; k < ND; k++)
        fprintf(f, "%s{\"x\":%.9f,\"y\":%.9f,\"z\":%.9f}", k ? "," : "",
                starts[k].x, starts[k].y, starts[k].z);
    fprintf(f, "],\n  \"goals\": [");
    for (int k = 0; k < ND; k++)
        fprintf(f, "%s{\"x\":%.9f,\"y\":%.9f,\"z\":%.9f}", k ? "," : "",
                goals[k].x, goals[k].y, goals[k].z);
    fprintf(f, "],\n");
    fprintf(f, "  \"params\": { \"clearance\": %.2f, \"droneRadius\": %.2f, \"maxSpeed\": %.2f, "
               "\"climbSpeed\": %.2f, \"climbTimeWeight\": %.3f, "
               "\"descentTimeWeight\": %.3f, \"maxClimbAngle\": %.1f, \"minTurnRadius\": %.2f, "
               "\"maxCeil\": %.2f, \"res\": %.2f },\n",
            p->clearance, p->droneRadius, p->maxSpeed, p->climbSpeed,
            p->climbTimeWeight, p->descentTimeWeight, p->maxClimbAngle,
            p->minTurnRadius, p->maxCeil, p->res);
    fprintf(f, "  \"coverageParams\": { \"coverageRatio\": %.4f, "
               "\"effectiveCoverageRatio\": %.4f, "
               "\"effectiveCoverageRule\": \"at_least_one_feasible_viewpoint\", \"fovDeg\": %.2f, "
               "\"cameraPitchLimitDeg\": %.2f, \"cameraYawRangeDeg\": 360.0, "
               "\"maxRange_m\": %.2f, \"sampleStep_m\": %.3f, \"incidenceDeg\": %.2f, "
               "\"shotBase_s\": %.3f, \"shotRate_s_per_m\": %.4f, "
               "\"shotDistMin_m\": %.2f, \"shotDistMax_m\": %.2f, "
               "\"distLevels\": %d, \"restarts\": %d, \"refineTop\": %d },\n",
            p->effectiveCoverageRatio, p->effectiveCoverageRatio,
            cov->fovDeg, cov->pitchLimitDeg, cov->maxRange, cov->sampleStep,
            cov->incidenceDeg, cov->shotBase, cov->shotRate,
            cov->shotDistMin, cov->shotDistMax, p->coverDistLevels,
            p->coverRestarts, p->coverRefineTop);
    double minClearAll = cov->d[0].minClear;
    int activeDrones = 0;
    for (int k = 0; k < ND; k++) {
        minClearAll = fmin(minClearAll, cov->d[k].minClear);
        if (cov->d[k].shotCount > 0) activeDrones++;
    }
    fprintf(f, "  \"metrics\": { \"time_s\": %.2f, \"totalTime_s\": %.2f, "
               "\"timeSum_s\": %.2f, \"flightTimeSum_s\": %.2f, \"shotTimeSum_s\": %.2f, "
               "\"makespan_s\": %.2f, \"minClearance_m\": %.2f, \"planning_ms\": %.0f, "
               "\"activeDrones\": %d, \"idleDrones\": %d },\n",
            cov->totalTimeSum, cov->totalTimeSum, cov->totalTimeSum,
            cov->flightTimeSum, cov->shotTimeSum, cov->makespan, minClearAll, planMs,
            activeDrones, ND - activeDrones);
    fprintf(f, "  \"coverage\": { \"targetMet\": %s, ", cov->targetMet ? "true" : "false");
    fprintf(f, "\"multiViewMinAngleDeg\": %.1f, \"multiViewCoveredSamples\": %d, \"multiViewCoverageRatio\": %.8f, ",
            COV_MULTI_VIEW_ANGLE_DEG, cov->multiViewCovered,
            cov->sampleCount ? (double)cov->multiViewCovered / cov->sampleCount : 0.0);
    fprintf(f, "\"requiredRatio\": %.4f, \"achievedRatio\": %.4f, "
               "\"effectiveRequiredRatio\": %.4f, \"effectiveCoverageRatio\": %.4f, "
               "\"sampleCount\": %d, \"effectiveSampleCount\": %d, "
               "\"effectiveCoveredSamples\": %d, \"effectiveUncoveredSamples\": %d, "
               "\"unionCoveredSamples\": %d, "
               "\"requiredSamples\": %d, \"uncoveredSamples\": %d, \"overlapSamples\": %d, "
               "\"unreachableSamples\": %d, \"ignoredSamples\": %d, \"droneCoveredSamples\": [",
            p->effectiveCoverageRatio, cov->ratio, p->effectiveCoverageRatio,
            cov->effectiveRatio,
            cov->sampleCount, cov->effectiveSampleCount, cov->effectiveCoveredSamples,
            cov->effectiveSampleCount - cov->effectiveCoveredSamples, cov->unionCovered,
            cov->required, cov->sampleCount - cov->unionCovered, cov->overlap,
            cov->unreachable, cov->unreachable);
    for (int k = 0; k < ND; k++)
        fprintf(f, "%s%d", k ? "," : "", cov->droneCovered[k]);
    fprintf(f, "], \"droneShotCounts\": [");
    for (int k = 0; k < ND; k++)
        fprintf(f, "%s%d", k ? "," : "", cov->d[k].shotCount);
    fprintf(f, "], \"buildings\": [\n");
    for (int i = 0; i < cov->buildingCount; i++) {
        const BuildingCoverage *b = &cov->buildings[i];
        double achieved = b->sampleCount > 0
            ? (double)b->coveredSamples / b->sampleCount : 0.0;
        double effective = b->effectiveSampleCount > 0
            ? (double)b->effectiveCoveredSamples / b->effectiveSampleCount : 0.0;
        fprintf(f, "    {\"id\":%d,\"name\":", i + 1);
        json_write_string(f, b->name);
        fprintf(f, ",\"sampleCount\":%d,\"effectiveSampleCount\":%d,"
                   "\"effectiveCoveredSamples\":%d,\"requiredSamples\":%d,"
                   "\"coveredSamples\":%d,\"unreachableSamples\":%d,"
                   "\"achievedRatio\":%.6f,\"effectiveAchievedRatio\":%.6f}%s\n",
                b->sampleCount, b->effectiveSampleCount,
                b->effectiveCoveredSamples, b->requiredSamples,
                b->coveredSamples, b->unreachableSamples, achieved, effective,
                i + 1 < cov->buildingCount ? "," : "");
    }
    fprintf(f, "] },\n  \"drones\": [\n");
    for (int k = 0; k < ND; k++) {
        const DroneResult *d = &cov->d[k];
        fprintf(f, "    {\n      \"id\": %d,\n", k + 1);
        fprintf(f, "      \"start\": {\"x\":%.9f,\"y\":%.9f,\"z\":%.9f},\n",
                starts[k].x, starts[k].y, starts[k].z);
        fprintf(f, "      \"goal\": {\"x\":%.9f,\"y\":%.9f,\"z\":%.9f},\n",
                goals[k].x, goals[k].y, goals[k].z);
        fprintf(f, "      \"metrics\": { \"waypointCount\": %d, \"length_m\": %.2f, "
                   "\"flightTime_s\": %.2f, \"shotTime_s\": %.2f, "
                   "\"totalTime_s\": %.2f, \"minClearance_m\": %.2f, "
                   "\"coveredSamples\": %d, \"shotCount\": %d },\n",
                d->waypointCount, d->length, d->flightTime, d->shotTimeSum,
                d->totalTime, d->minClear, d->coveredSamples, d->shotCount);
        fprintf(f, "      \"shots\": [\n");
        for (int i = 0; i < d->shotCount; i++) {
            fprintf(f, "        {%s\"pathIndex\": %d, \"x\":%.9f,\"y\":%.9f,\"z\":%.9f, "
                       "\"axis\":{\"x\":%.12f,\"y\":%.12f,\"z\":%.12f}, "
                       "\"dist_m\":%.12f, \"shotTime_s\":%.9f, "
                       "\"coveredSamples\":%d, \"uniqueSamples\":%d,"
                       "\"coveredByBuilding\":[",
                    d->infill[i] ? "\"supplemental\":true, " : "", d->shotIdxInPath[i],
                    d->shotPos[i].x, d->shotPos[i].y, d->shotPos[i].z,
                    d->shotAim[i].x, d->shotAim[i].y, d->shotAim[i].z,
                    d->shotDist[i], d->shotTime[i],
                    d->shotCoverCount[i], d->shotUnique ? d->shotUnique[i] : 0);
            for (int j = 0; j < d->shotBuildingCount[i]; j++) {
                int building = d->shotBuildingCoverage[i][j].buildingId - 1;
                fprintf(f, "%s{\"id\":%d,\"name\":",
                        j ? "," : "", building + 1);
                json_write_string(f, cov->buildings[building].name);
                fprintf(f, ",\"samples\":%d}",
                        d->shotBuildingCoverage[i][j].sampleCount);
            }
            fprintf(f, "]");
            DetailPartner pair = d->partners[i];
            if (pair.fixedRow) fprintf(f,",\"detailPartner\":{\"fixedShotRow\":%d,\"sharedTracks\":%d,"
                "\"imageTiles\":%d,\"sharedGapCells\":%d,\"exampleTargetENU\":[%.9f,%.9f,%.9f],"
                "\"exampleAngleDeg\":%.4f}",pair.fixedRow,pair.sharedTracks,pair.tiles,pair.cells,
                pair.target.x,pair.target.y,pair.target.z,pair.angleDeg);
            fprintf(f, "}%s\n", i < d->shotCount - 1 ? "," : "");
        }
        fprintf(f, "      ],\n      \"path\": [\n");
        for (int i = 0; i < paths[k].n; i++) {
            fprintf(f, "        {\"x\":%.9f,\"y\":%.9f,\"z\":%.9f,\"shot\":%d}%s\n",
                    paths[k].p[i].x, paths[k].p[i].y, paths[k].p[i].z,
                    (d->isShot && d->isShot[i]) ? 1 : 0,
                    i < paths[k].n - 1 ? "," : "");
        }
        fprintf(f, "      ],\n      \"polyline\": \"");
        for (int i = 0; i < paths[k].n; i++) {
            fprintf(f, "(%.9f,%.9f,%.9f)", paths[k].p[i].x, paths[k].p[i].y, paths[k].p[i].z);
            if (i < paths[k].n - 1) fprintf(f, "-");
        }
        fprintf(f, "\"\n    }%s\n", k + 1 < ND ? "," : "");
    }
    fprintf(f, "  ]\n}\n");
    int ok = !ferror(f);
    if (fclose(f) != 0) ok = 0;
    return ok;
}




static int parse_double_value(const char *s, double *out) {
    char *end;
    errno = 0;
    double value = strtod(s, &end);
    if (end == s || *end != '\0' || errno == ERANGE || !isfinite(value)) return 0;
    *out = value;
    return 1;
}

static int parse_vec(const char *s, Vec3 *out) {
    char *end;
    errno = 0;
    double x = strtod(s, &end);
    if (end == s || *end != ',' || errno == ERANGE || !isfinite(x)) return 0;
    const char *ys = end + 1;
    errno = 0;
    double y = strtod(ys, &end);
    if (end == ys || *end != ',' || errno == ERANGE || !isfinite(y)) return 0;
    const char *zs = end + 1;
    errno = 0;
    double z = strtod(zs, &end);
    if (end == zs || errno == ERANGE || !isfinite(z)) return 0;
    while (isspace((unsigned char)*end)) end++;
    if (*end != '\0') return 0;
    *out = v3(x, y, z);
    return 1;
}

static int option_value(int argc, char **argv, int *i, const char **value) {
    if (*i + 1 >= argc) {
        fprintf(stderr, "选项 %s 缺少参数\n", argv[*i]);
        return 0;
    }
    *value = argv[++(*i)];
    return 1;
}

static void print_usage(const char *prog) {
    printf(
        "用法: %s <scene.obj> --drones N \\\n"
        "        --start1 x,y,z --goal1 x,y,z ... \\\n"
        "        --startN x,y,z --goalN x,y,z [选项]\n"
        "\n"
        "  多建筑联合覆盖版：scene.obj 可用不同的 OBJ o/g 对象组标识多栋建筑；\n"
        "  每栋建筑分别达到 --coverage 覆盖率（默认 100%%），允许重叠拍摄。\n"
        "  相机水平偏航可 360 度转动，光轴俯仰限制为相对水平面的 ±30°（可配置）；\n"
        "  --fov 仍限制每张照片的圆锥视场，并检查建筑遮挡。\n"
        "  目标 = 加权飞行成本 + 拍照时间最小；输出的飞行时间仍为实际未加权时间。\n"
        "  允许某架 0 拍照（只按自己起点→终点空飞），因此 1 架 = N 架中 N-1 架不动，\n"
        "  2 架 = N 架中 N-2 架不动；起点=终点时空跑为 0，可严格等价。\n"
        "  起点/终点允许任意相同或不同（例如同一机库起飞、各自往返）。\n"
        "\n"
        "  架数 N：\n"
        "    --drones <N>        显式指定 1..%d 架（必须给足 N 对端点）\n"
        "    省略 --drones        按实际给出的端点数自动推断\n"
        "  端点写法（二选一，可混用但不可重复）：\n"
        "    --start1/--goal1 ... --startN/--goalN    编号写法，编号从 1 连续到 N\n"
        "    --start/--goal 各出现 N 次               兼容写法，依次对应 1..N 号机\n"
        "\n"
        "选项:\n"
        "  --clearance <m>       离建筑最小距离（默认 5.0）\n"
        "  --speed <m/s>         水平巡航速度（默认 12）\n"
        "  --climb <m/s>         垂直速度（默认 4）\n"
        "  --climb-time-weight <x>   上行规划时间权重（默认 1.2）\n"
        "  --descent-time-weight <x> 下行规划时间权重（默认 0.8）\n"
        "  --climb-angle <deg>   最大爬升角（默认 30）\n"
        "  --turn-radius <m>     最小转弯半径（默认 8，0=不限）\n"
        "  --res <m>             栅格分辨率（默认 2.0）\n"
        "  --padding <m>         包围盒外扩（默认 30）\n"
        "  --max-ceil <m>        飞行高度上限（默认不限）\n"
        "  --infill-seconds <s>    原航线达标后自动补拍，多机额外飞行与拍照总秒数（默认 0）\n"
        "  --infill-tracks <file>     Score target views with observed sparse ENU tracks\n"
        "  --infill-targets <file>    ENU x y z nx ny nz [filled total] per cell (10 cm counts)\n"
        "  --infill-width <px> / --infill-height <px>    Capture dimensions for scoring (2048 x 1536)\n"
        "  --infill-max-shots <n>    Maximum additional shots within the infill time budget\n"
        "  --infill-fov <deg>      固定航线补拍可保证的最小相机视场角（含空闲无人机）\n"
        "  --fixed-shots <file>    按文件顺序校验固定拍摄点，逐行输入机号、位置 XYZ、目标 XYZ、视场角\n"
        "  --output <file>       输出 JSON（默认 drone_path_nuav.json）\n"
        "  --quiet               关闭过程日志\n"
        "  --coverage <0..1>     有效采样点覆盖率要求（默认 1.0 = 有效点 100%%）\n"
        "  --fov <deg>           相机视锥全角（默认 70）\n"
        "  --camera-pitch-limit <deg> 相机光轴相对水平面的俯仰上限（默认 30，范围 0..90）\n"
        "  --shot-range <m>      最大拍照距离（默认 80）\n"
        "  --sample-step <m>     外表面采样间距（默认 = res）\n"
        "  --shot-base <s>       单张基础拍照时间（默认 1.5）\n"
        "  --shot-rate <s/m>     距离附加拍照时间（默认 0.12）\n"
        "  --shot-dist-min <m>   最近拍照距离（默认 clearance+droneRadius+res）\n"
        "  --shot-dist-max <m>   最远拍照距离（默认 30）\n"
        "  --shot-levels <n>     距离档位数 1..6（默认 4）\n"
        "  --incidence <deg>     最大视线-法线夹角（默认 70）\n"
        "  --seed <n>            启发式随机种子（默认 20240611）\n"
        "  --restarts <n>       组合搜索多 seed 重启轮数 0..%d（0/默认=自动 2，建议 2..6）\n"
        "  --refine-top <k>     精确 A* 复核的候选数 0..%d（0/默认=自动：小场景全池 %d、大场景 4）\n"
        "                       复现早期版本用：--restarts 1 --refine-top 2\n"
        "  --anytime <轮数>      兼容保留（通用版使用内部固定 A* 权重）\n",
        prog, MAX_DRONES, COV_MAX_RESTARTS, COVN_TOP_ORDER, COVN_TOP_ORDER);
}
int main(int argc, char **argv) {

    if (argc < 2 || !strcmp(argv[1], "-h") || !strcmp(argv[1], "--help")) {
        print_usage(argv[0]); return 0;
    }
    Params p = default_params();
    strcpy(p.output, "drone_path_nuav.json");
    const char *model = argv[1], *fixedFile = NULL;
    Vec3 starts[MAX_DRONES], goals[MAX_DRONES];
    int hasS[MAX_DRONES], hasG[MAX_DRONES];
    for (int k = 0; k < MAX_DRONES; k++) {
        starts[k] = goals[k] = v3(0, 0, 0);
        hasS[k] = hasG[k] = 0;
    }
    int legacyS = 0, legacyG = 0;
    int ndArg = 0;          

    for (int i = 2; i < argc; i++) {
        const char *value = NULL;
        if (!strcmp(argv[i], "--quiet")) { p.verbose = 0; continue; }
        if (!strcmp(argv[i], "--no-coverage")) {
            fprintf(stderr, "本程序是通用联合覆盖版（1..%d 架），不支持 --no-coverage；"
                            "请用 --drones N 选择架数\n", MAX_DRONES);
            return 1;
        }
        

        if (!strncmp(argv[i], "--start", 7) || !strncmp(argv[i], "--goal", 6)) {
            int isStart = !strncmp(argv[i], "--start", 7);
            const char *tail = argv[i] + (isStart ? 7 : 6);
            int slot;
            if (*tail == '\0') {
                slot = isStart ? legacyS++ : legacyG++;
            } else {
                char *endp;
                errno = 0;
                long num = strtol(tail, &endp, 10);
                if (*endp != '\0' || num < 1 || num > MAX_DRONES || errno == ERANGE) {
                    fprintf(stderr, "端点选项 %s 的编号必须是 1..%d 的整数\n",
                            argv[i], MAX_DRONES);
                    return 1;
                }
                slot = (int)num - 1;
            }
            if (slot < 0 || slot >= MAX_DRONES) {
                fprintf(stderr, "端点数量超过上限 %d 架（每架最多一个起点/终点）\n",
                        MAX_DRONES);
                return 1;
            }
            if (isStart ? hasS[slot] : hasG[slot]) {
                fprintf(stderr, "%d 号机的%s被重复指定\n", slot + 1,
                        isStart ? "起点" : "终点");
                return 1;
            }
            if (!option_value(argc, argv, &i, &value) ||
                !parse_vec(value, isStart ? &starts[slot] : &goals[slot])) {
                fprintf(stderr, "坐标格式应为有限数值 x,y,z\n");
                return 1;
            }
            if (isStart) hasS[slot] = 1; else hasG[slot] = 1;
            continue;
        }
        if (!option_value(argc, argv, &i, &value)) return 1;
        if (!strcmp(argv[i - 1], "--infill-tracks")) { p.infillTracks = value; continue; }
        if (!strcmp(argv[i - 1], "--infill-targets")) { p.infillTargets = value; continue; }
        if (!strcmp(argv[i - 1], "--fixed-shots")) { fixedFile = value; continue; }
        if (!strcmp(argv[i - 1], "--output")) {
            if (strlen(value) >= sizeof(p.output)) {
                fprintf(stderr, "--output 路径过长\n");
                return 1;
            }
            strcpy(p.output, value);
            continue;
        }
        double number;
        if (!parse_double_value(value, &number)) {
            fprintf(stderr, "选项 %s 需要有限数值参数\n", argv[i - 1]);
            return 1;
        }
        if (!strcmp(argv[i - 1], "--drones") || !strcmp(argv[i - 1], "--num-drones")) {
            if (number < 1 || number > MAX_DRONES || floor(number) != number) {
                fprintf(stderr, "--drones 必须是 1..%d 的整数\n", MAX_DRONES);
                return 1;
            }
            ndArg = (int)number;
        }
        else if (!strcmp(argv[i - 1], "--clearance")) p.clearance = number;
        else if (!strcmp(argv[i - 1], "--speed")) p.maxSpeed = number;
        else if (!strcmp(argv[i - 1], "--climb")) p.climbSpeed = number;
        else if (!strcmp(argv[i - 1], "--climb-time-weight")) p.climbTimeWeight = number;
        else if (!strcmp(argv[i - 1], "--descent-time-weight")) p.descentTimeWeight = number;
        else if (!strcmp(argv[i - 1], "--climb-angle")) p.maxClimbAngle = number;
        else if (!strcmp(argv[i - 1], "--turn-radius")) p.minTurnRadius = number;
        else if (!strcmp(argv[i - 1], "--res")) p.res = number;
        else if (!strcmp(argv[i - 1], "--padding")) p.boundsPadding = number;
        else if (!strcmp(argv[i - 1], "--max-ceil")) p.maxCeil = number;
        else if (!strcmp(argv[i - 1], "--anytime")) {
            if (number < 1 || number > 4 || floor(number) != number) {
                fprintf(stderr, "--anytime 必须是 1..4 的整数\n");
                return 1;
            }
            p.anytimeRounds = (int)number;   
            fprintf(stderr, "[warn] --anytime 在联合覆盖模式下不生效"
                            "（航段 A* 使用内部固定权重），该参数已忽略\n");
        }
        else if (!strcmp(argv[i - 1], "--coverage")) p.effectiveCoverageRatio = number;
        else if (!strcmp(argv[i - 1], "--infill-fov")) {
            if (number < 10 || number > 120) { fprintf(stderr, "--infill-fov must be 10..120 degrees\n"); return 1; }
            p.infillFov = number;
        }
        else if (!strcmp(argv[i - 1], "--infill-max-shots")) {
            if (number < 1 || number > MAX_DRONES * COV_MAX_SHOTS || floor(number) != number) {
                fprintf(stderr, "Invalid infill shot limit\n"); return 1;
            }
            p.infillMaxShots = (int)number;
        }
        else if (!strcmp(argv[i - 1], "--infill-width") || !strcmp(argv[i - 1], "--infill-height")) {
            if (number < 64 || number > 8192 || floor(number) != number) {
                fprintf(stderr, "Infill image dimensions must be integers in 64..8192\n"); return 1;
            }
            if (!strcmp(argv[i - 1], "--infill-width")) p.infillWidth = (int)number;
            else p.infillHeight = (int)number;
        }
        else if (!strcmp(argv[i - 1], "--infill-seconds")) {
            if (number < 0) { fprintf(stderr, "--infill-seconds must be nonnegative\n"); return 1; }
            p.infillSeconds = number;
        }
        else if (!strcmp(argv[i - 1], "--fov")) p.coverFovDeg = number;
        else if (!strcmp(argv[i - 1], "--camera-pitch-limit")) p.coverPitchLimitDeg = number;
        else if (!strcmp(argv[i - 1], "--shot-range")) p.coverMaxRange = number;
        else if (!strcmp(argv[i - 1], "--sample-step")) p.coverSampleStep = number;
        else if (!strcmp(argv[i - 1], "--shot-base")) p.coverShotBase = number;
        else if (!strcmp(argv[i - 1], "--shot-rate")) p.coverShotRate = number;
        else if (!strcmp(argv[i - 1], "--shot-dist-min")) p.coverShotDistMin = number;
        else if (!strcmp(argv[i - 1], "--shot-dist-max")) p.coverShotDistMax = number;
        else if (!strcmp(argv[i - 1], "--incidence")) p.coverIncidenceDeg = number;
        else if (!strcmp(argv[i - 1], "--shot-levels")) {
            if (number < 1 || number > 6 || floor(number) != number) {
                fprintf(stderr, "--shot-levels 必须是 1..6 的整数\n");
                return 1;
            }
            p.coverDistLevels = (int)number;
        } else if (!strcmp(argv[i - 1], "--restarts")) {
            if (number < 0 || number > COV_MAX_RESTARTS || floor(number) != number) {
                fprintf(stderr, "--restarts 必须是 0..%d 的整数（0=自动）\n", COV_MAX_RESTARTS);
                return 1;
            }
            p.coverRestarts = (int)number;
        } else if (!strcmp(argv[i - 1], "--refine-top")) {
            if (number < 0 || number > COVN_TOP_ORDER || floor(number) != number) {
                fprintf(stderr, "--refine-top 必须是 0..%d 的整数（0=自动）\n", COVN_TOP_ORDER);
                return 1;
            }
            p.coverRefineTop = (int)number;
        } else if (!strcmp(argv[i - 1], "--seed")) {
            if (number < 0 || number > 4294967295.0 || floor(number) != number) {
                fprintf(stderr, "--seed 必须是 0..4294967295 的整数\n");
                return 1;
            }
            p.coverSeed = (unsigned)number;
        } else {
            fprintf(stderr, "未知参数: %s\n", argv[i - 1]);
            return 1;
        }
    }
    if (p.infillTracks && !p.infillTargets) { fprintf(stderr,"--infill-tracks requires --infill-targets\n"); return 1; }
    if (p.infillTargets && (!fixedFile || p.infillSeconds <= 0)) {
        fprintf(stderr, "--infill-targets requires --fixed-shots and a positive --infill-seconds budget\n");
        return 1;
    }
    if (p.clearance < 0 || p.maxSpeed <= 0 || p.climbSpeed <= 0 ||
        p.climbTimeWeight <= 0 || p.descentTimeWeight <= 0 ||
        p.maxClimbAngle < 1 || p.maxClimbAngle > 90 ||
        p.minTurnRadius < 0 || p.res <= 0 || p.boundsPadding < 0 ||
        p.maxCeil < 0 || p.maxExpansions <= 0) {
        fprintf(stderr, "参数超出有效范围：速度/时间权重/分辨率须为正，爬升角须在 [1,90]，其余距离不得为负\n");
        return 1;
    }
    if (p.coverShotDistMin <= 0)
        p.coverShotDistMin = p.clearance + p.droneRadius + p.res;
    if (p.coverShotDistMax < p.coverShotDistMin)
        p.coverShotDistMax = p.coverShotDistMin;
    if (p.coverShotDistMax > p.coverMaxRange * 0.98) {
        fprintf(stderr, "[warn] --shot-dist-max 超过 --shot-range，已按后者收敛\n");
        p.coverShotDistMax = p.coverMaxRange * 0.98;
    }
    if (p.effectiveCoverageRatio <= 0 || p.effectiveCoverageRatio > 1 ||
        p.coverFovDeg <= 1 || p.coverFovDeg >= 170 ||
        p.coverPitchLimitDeg < 0 || p.coverPitchLimitDeg > 90 ||
        p.coverIncidenceDeg <= 1 || p.coverIncidenceDeg >= 90 ||
        p.coverMaxRange <= 0 || p.coverSampleStep < 0 ||
        p.coverShotBase < 0 || p.coverShotRate < 0 ||
        p.coverShotDistMin <= 0) {
        fprintf(stderr,
                "覆盖参数超出范围：ratio∈(0,1], fov∈(1,170), camera-pitch-limit∈[0,90], incidence∈(1,90), "
                "shot-range/shot-dist-min 须为正，其余不得为负\n");
        return 1;
    }
    if (p.coverShotDistMax > p.boundsPadding + p.clearance && p.verbose)
        fprintf(stderr, "[warn] --padding 偏小，部分远视点可能落在规划域外；"
                        "建议 --padding >= --shot-dist-max + --clearance\n");
    

    int maxSlot = 0;
    for (int k = 0; k < MAX_DRONES; k++)
        if (hasS[k] || hasG[k]) maxSlot = k + 1;
    int provided = maxSlot;
    if (legacyS > provided) provided = legacyS;
    if (legacyG > provided) provided = legacyG;
    if (ndArg > 0) {
        if (ndArg < 1 || ndArg > MAX_DRONES) {
            fprintf(stderr, "--drones 必须是 1..%d 的整数\n", MAX_DRONES);
            return 1;
        }
        if (provided != ndArg) {
            fprintf(stderr, "--drones %d 但实际提供了 %d 架的端点，二者必须一致\n",
                    ndArg, provided);
            return 1;
        }
        ND = ndArg;
    } else {
        if (provided < 1) {
            fprintf(stderr, "请给出至少一架的起点与终点（--start1/--goal1 ...）\n");
            return 1;
        }
        ND = provided;
    }
    for (int k = 0; k < ND; k++) {
        if (!hasS[k] || !hasG[k]) {
            fprintf(stderr, "缺少 %d 号机的%s（编号须从 1 连续到 %d，"
                            "或用 --start / --goal 各写 %d 次）\n",
                    k + 1, !hasS[k] ? "起点" : "终点", ND, ND);
            return 1;
        }
    }
    double t0 = (double)clock() / CLOCKS_PER_SEC;
    printf("=== %d 无人机联合覆盖三维路径规划（C，通用版）===\n", ND);
    printf("目标: 加权飞行成本 + 拍照时间最小（上行×%.2f，下行×%.2f；水平不加权）"
           " | 输出飞行时间为实际值 | 约束: 有效表面覆盖率 %.1f%%"
           " | 允许重叠拍摄 | 允许某架 0 拍照\n",
           p.climbTimeWeight, p.descentTimeWeight, 100.0 * p.effectiveCoverageRatio);
    for (int k = 0; k < ND; k++)
        printf("  %d号机: start (%.1f,%.1f,%.1f) → goal (%.1f,%.1f,%.1f)\n",
               k + 1, starts[k].x, starts[k].y, starts[k].z,
               goals[k].x, goals[k].y, goals[k].z);

    Scene sc = {0};
    mesh_init(&sc.mesh);
    int result = 1;
    int cells[2 * MAX_DRONES][3];
    int *near[2 * MAX_DRONES];
    for (int e = 0; e < 2 * MAX_DRONES; e++) near[e] = NULL;
    Path paths[MAX_DRONES];
    for (int k = 0; k < ND; k++) { paths[k].p = NULL; paths[k].n = 0; }
    CoverNResult cov; memset(&cov, 0, sizeof(cov));
    if (load_obj(model, &sc.mesh) < 0) goto cleanup;
    if (sc.mesh.nverts == 0 || sc.mesh.nfaces == 0) {
        fprintf(stderr, "OBJ 中没有有效顶点或三角面\n");
        goto cleanup;
    }
    printf("检测到建筑对象/组: %d\n", sc.mesh.nBuildings);
    for (int i = 0; i < sc.mesh.nBuildings; i++)
        printf("  建筑 %d: %s\n", i + 1, sc.mesh.buildingNames[i]);
    if (!scene_finalize(&sc, p)) goto cleanup;
    printf("栅格: %d x %d x %d = %.1f 万格 (res=%.2fm)\n",
           sc.nx, sc.ny, sc.nz, sc.totalCells / 1e4, p.res);
    printf("域: [%.1f,%.1f,%.1f] → [%.1f,%.1f,%.1f]\n",
           sc.bounds[0], sc.bounds[1], sc.bounds[2],
           sc.bounds[3], sc.bounds[4], sc.bounds[5]);
    printf("参数: clearance=%.2f speed=%.1f climb=%.1f climbWeight=%.2f "
           "descentWeight=%.2f turnR=%.1f fov=%.1f pitchLimit=±%.1f°\n",
           p.clearance, p.maxSpeed, p.climbSpeed, p.climbTimeWeight,
           p.descentTimeWeight, p.minTurnRadius, p.coverFovDeg,
           p.coverPitchLimitDeg);

    
    for (int e = 0; e < 2 * ND; e++) {
        Vec3 w = e < ND ? starts[e] : goals[e - ND];
        for (int axis = 0; axis < 3; axis++) {
            double c = axis == 0 ? w.x : axis == 1 ? w.y : w.z;
            if (c < sc.bounds[axis] || c > sc.bounds[axis + 3]) {
                fprintf(stderr, "%d 号机%s超出规划域，请检查坐标 / padding\n",
                        (e % ND) + 1, e < ND ? "起点" : "终点");
                goto cleanup;
            }
        }
        sc_world_to_cell(&sc, w, cells[e]);
        if (!sc_in_grid(&sc, cells[e][0], cells[e][1], cells[e][2]) ||
            !sc_point_free(&sc, w)) {
            fprintf(stderr, "%d 号机%s不满足净空/高度约束；请提供安全端点，未生成路径\n",
                    (e % ND) + 1, e < ND ? "起点" : "终点");
            goto cleanup;
        }
    }

    Planner pl; planner_init(&pl, &sc, &p);
    for (int e = 0; e < 2 * ND; e++) {
        near[e] = nearest_free(&pl, cells[e]);
        if (!near[e]) {
            fprintf(stderr, "%d 号机%s附近找不到可飞栅格，未生成路径\n",
                    (e % ND) + 1, e < ND ? "起点" : "终点");
            goto cleanup;
        }
    }
    for (int e = 0; e < 2 * ND; e++)
        if (near[e] != cells[e])
            fprintf(stderr, "[info] %d 号机%s所在栅格中心不可飞，A* 将连接到附近可飞格\n",
                    (e % ND) + 1, e < ND ? "起点" : "终点");

    if (!run_coverageN(&sc, &p, &pl, starts, goals, paths, &cov, fixedFile)) goto cleanup;
    for (int k = 0; k < ND; k++)
        if (!paths[k].p || paths[k].n < 1) {
            fprintf(stderr, "未生成 %d 号机的有效路径\n", k + 1);
            goto cleanup;
        }

    
    for (int k = 0; k < ND; k++) {
        double minClear = sc_sd(&sc, paths[k].p[0]);
        for (int i = 1; i < paths[k].n; i++) {
            Vec3 a = paths[k].p[i - 1], b = paths[k].p[i];
            double sampleCount = ceil(v_dist(a, b) / 0.25);
            if (!isfinite(sampleCount) || sampleCount > INT_MAX) {
                fprintf(stderr, "%d 号机路径过长，无法执行最终净空采样校验\n", k + 1);
                goto cleanup;
            }
            int steps = (int)sampleCount; if (steps < 1) steps = 1;
            for (int j = 0; j <= steps; j++) {
                Vec3 q = v_add(a, v_mul(v_sub(b, a), (double)j / steps));
                double d = sc_sd(&sc, q);
                if (d < minClear) minClear = d;
            }
        }
        cov.d[k].minClear = minClear;
        if (minClear < sc.minV - 1e-6) {
            fprintf(stderr, "%d 号机最终净空校验失败（%.2f < %.2f），拒绝写出路径\n",
                    k + 1, minClear, sc.minV);
            goto cleanup;
        }
    }

    double planMs = ((double)clock() / CLOCKS_PER_SEC - t0) * 1000.0;
    printf("\n=== 结果 ===\n");
    printf("★ 有效覆盖率: %.2f%%（%d/%d 有效点，要求 %.2f%%）"
           " | 全部采样点覆盖率: %.2f%%（%d/%d）"
           " | 忽略难覆盖点 %d | 重复拍摄（≥2架）%d 点\n",
           100.0 * cov.effectiveRatio, cov.effectiveCoveredSamples,
           cov.effectiveSampleCount, 100.0 * p.effectiveCoverageRatio,
           100.0 * cov.ratio, cov.unionCovered, cov.sampleCount,
           cov.unreachable, cov.overlap);
    for (int i = 0; i < cov.buildingCount; i++) {
        const BuildingCoverage *b = &cov.buildings[i];
        double achieved = b->sampleCount > 0
            ? 100.0 * b->coveredSamples / b->sampleCount : 0.0;
        double effective = b->effectiveSampleCount > 0
            ? 100.0 * b->effectiveCoveredSamples / b->effectiveSampleCount : 0.0;
        printf("  建筑 %s: 总采样覆盖 %.2f%% (%d/%d)，有效覆盖 %.2f%% (%d/%d)，"
               "要求 %d，有效不可达 %d\n",
               b->name, achieved, b->coveredSamples, b->sampleCount,
               effective, b->effectiveCoveredSamples, b->effectiveSampleCount,
               b->requiredSamples, b->unreachableSamples);
    }
    {
        int active = 0;
        for (int k = 0; k < ND; k++) if (cov.d[k].shotCount > 0) active++;
        printf("  参与拍摄 %d / %d 架；其余 %d 架仅按各自起点→终点空飞"
               "（起终点相同则耗时 0），时间仍计入总和\n",
               active, ND, ND - active);
    }
    for (int k = 0; k < ND; k++) {
        DroneResult *d = &cov.d[k];
        printf("  %d号机: 拍照 %d 次 | 单独覆盖 %d 点 | 实际飞行 %.2fs + 拍照 %.2fs "
               "= %.2fs | 航点 %d | 长度 %.2fm | 最小净空 %.2fm\n",
               k + 1, d->shotCount, d->coveredSamples, d->flightTime,
               d->shotTimeSum, d->totalTime, d->waypointCount, d->length, d->minClear);
        if (p.verbose)
            for (int i = 0; i < d->shotCount; i++)
                printf("    [shot %d] (%.2f, %.2f, %.2f) 距离 %.1fm 拍照 %.2fs "
                       "覆盖 %d 点（独占 %d）\n",
                       i + 1, d->shotPos[i].x, d->shotPos[i].y, d->shotPos[i].z,
                       d->shotDist[i], d->shotTime[i], d->shotCoverCount[i],
                       d->shotUnique ? d->shotUnique[i] : 0);
    }
    printf("★ 实际时间和 ΣT = %.2f s （%d 架之和：", cov.totalTimeSum, ND);
    for (int k = 0; k < ND; k++)
        printf("%s%.2f", k ? " + " : "", cov.d[k].totalTime);
    printf("）| 仅供参考的并行完成时间 %.2f s | 规划耗时 %.0f ms\n",
           cov.makespan, planMs);
    for (int k = 0; k < ND; k++) {
        printf("%d号机路径（[shot] 为悬停拍照点）:\n  ", k + 1);
        for (int i = 0; i < paths[k].n; i++) {
            printf("(%.9f, %.9f, %.9f)", paths[k].p[i].x, paths[k].p[i].y, paths[k].p[i].z);
            if (cov.d[k].isShot && cov.d[k].isShot[i]) printf("[shot]");
            if (i < paths[k].n - 1) printf(" - ");
            if ((i + 1) % 4 == 0) printf("\n  ");
        }
        printf("\n");
    }
    if (!write_outputN(&p, starts, goals, paths, planMs, &cov)) goto cleanup;
    printf("已写出: %s\n", p.output);
    result = 0;

cleanup:
    for (int k = 0; k < ND; k++) free(paths[k].p);
    for (int e = 0; e < 2 * ND; e++) if (near[e] != cells[e]) free(near[e]);
    coverage_resultN_free(&cov);
    scene_free(&sc);
    return result;
}

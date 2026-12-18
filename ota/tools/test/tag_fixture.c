/*
 * Host build of OTA_IMAGE_TAG_DEFINE() with a real board header, so
 * test_ota_tools.py can check that ota_flash.py parses exactly what the
 * firmware macro emits. Board header picked with
 * -DOTA_FIXTURE_BOARD_HEADER='"ota_board_ecu.h"'.
 */

#include OTA_FIXTURE_BOARD_HEADER
#include "ota_image_tag.h"

#if defined(_WIN32)
#define FIXTURE_API __declspec(dllexport)
#else
#define FIXTURE_API __attribute__((visibility("default")))
#endif

OTA_IMAGE_TAG_DEFINE();

FIXTURE_API const void *fixture_tag(void)
{
    return &ota_image_tag;
}

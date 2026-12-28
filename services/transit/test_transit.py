import pytest

from transit import MockTransit, parse_kid, tenant_kid, transit_name, user_kid


@pytest.mark.asyncio
async def test_roundtrip_and_shred():
    kid = user_kid("ten", "alice", 1)
    assert transit_name(kid) == "tenant.ten.user.alice.v1"
    parse_kid(kid)
    parse_kid(tenant_kid("ten", 1))
    t = MockTransit()
    ct = await t.encrypt(kid, b"hello pii")
    assert ct != b"hello pii"
    assert await t.decrypt(kid, ct) == b"hello pii"
    await t.destroy_kid(kid)
    with pytest.raises(Exception):
        await t.decrypt(kid, ct)


@pytest.mark.asyncio
async def test_user_key_is_not_tenant_key():
    t = MockTransit()
    user = user_kid("ten", "alice", 1)
    ten = tenant_kid("ten", 1)
    ct = await t.encrypt(user, b"secret")
    await t.encrypt(ten, b"other")
    with pytest.raises(Exception):
        await t.decrypt(ten, ct)
